import { readFile, writeFile } from "node:fs/promises";

import { Context, Data, Effect, Layer, Schema } from "effect";

import { AppContext } from "../context/index.js";
import { EducoderApi } from "../educoder-api/index.js";
import { ExerciseStartResponse } from "../educoder-api/interfaces/groups/exam.js";
import { type EducoderApiResponse, type FeatureWorkflow } from "./shared.js";

export class AnswerInputError extends Data.TaggedError("AnswerInputError")<{
  readonly message: string;
}> {}

export class ExamAccessError extends Data.TaggedError("ExamAccessError")<{
  readonly status: number;
  readonly message: string;
}> {}

const makeExamRequest = (courseId: string, examId: number, login: string) => ({
  params: {
    examId,
  },
  query: {
    coursesId: courseId,
    categoryId: examId,
    login,
    zzud: login,
  },
});

const makeBeginCommitRequest = (examId: number, login: string) => ({
  params: {
    examId,
  },
  query: {
    id: examId,
    zzud: login,
  },
});

const makeCommitRequest = (examId: number, login: string, commitMethod: number) => ({
  params: {
    examId,
  },
  query: {
    zzud: login,
  },
  payload: {
    categoryId: examId,
    commit_method: commitMethod,
  },
});

type ExamChoiceView = {
  readonly id: number;
  readonly selected: boolean;
  readonly text?: string;
};

type ExamTextAnswerView = {
  readonly position: number;
  readonly text: string;
};

const formatChoices = (
  choices: ReadonlyArray<{
    readonly choice_id: number;
    readonly choice_position: number;
    readonly choice_text: string;
    readonly user_answer_boolean?: boolean | null | undefined;
  }>,
  includeContent: boolean,
) => {
  const formatted: Record<number, ExamChoiceView> = {};

  for (const choice of choices) {
    formatted[choice.choice_position] = includeContent
      ? {
          id: choice.choice_id,
          selected: choice.user_answer_boolean ?? false,
          text: choice.choice_text,
        }
      : {
          id: choice.choice_id,
          selected: choice.user_answer_boolean ?? false,
        };
  }

  return formatted;
};

const formatTextAnswers = (answers: SnapshotQuestion["user_answer"]) => {
  const formatted: Record<number, ExamTextAnswerView> = {};

  for (const [index, answer] of (answers ?? []).entries()) {
    if (typeof answer === "string") {
      formatted[index + 1] = {
        position: index + 1,
        text: answer,
      };
      continue;
    }

    formatted[answer.choice_id] = {
      position: answer.choice_id,
      text: answer.answer_text,
    };
  }

  return formatted;
};

type ListExamsInput = {
  readonly courseId: string;
  readonly page: number;
  readonly limit: number;
  readonly type: string;
  readonly login?: string | undefined;
};

type ExamInput = {
  readonly courseId: string;
  readonly examId: number;
  readonly login?: string | undefined;
};

type SnapshotInput = {
  readonly examId: number;
  readonly snapshot: string;
};

const invalid = (message: string) => new AnswerInputError({ message });

const readLocal = (path: string, label: string) =>
  Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: () => invalid(`Cannot read ${label} file: ${path}`),
  });

const decodeSnapshot = Schema.decodeEffect(Schema.fromJsonString(ExerciseStartResponse));

const readSnapshot = Effect.fn("features.exam.readSnapshot")(function* ({ snapshot, examId }: SnapshotInput) {
  const text = yield* readLocal(snapshot, "snapshot");
  const raw = yield* decodeSnapshot(text).pipe(
    Effect.mapError(() => invalid("Invalid snapshot: expected start --json output.")),
  );
  if ((raw.status ?? 0) !== 0) {
    return yield* invalid(`Snapshot has unsuccessful status ${raw.status}.`);
  }
  if (raw.exercise?.id !== examId || !Number.isSafeInteger(examId) || examId <= 0) {
    return yield* invalid("Snapshot exam ID is missing or does not match.");
  }
  const groups = raw.exercise_question_types;
  if (!groups?.some((group) => group.items.length > 0)) {
    return yield* invalid("Snapshot lacks question groups with questions.");
  }
  return { raw, groups };
});

type ShowExamInput = SnapshotInput & {
  readonly templates?: string | undefined;
  readonly withChoiceContent: boolean;
};

type QuestionGroups = NonNullable<ExamStartRaw["exercise_question_types"]>;
type SnapshotQuestion = QuestionGroups[number]["items"][number];

const programCount = (question: SnapshotQuestion) => {
  const count = question.multi_count;
  return count != null && count > 0 && count <= 10000 ? count : null;
};

const programTarget = Effect.fn("features.exam.programTarget")(function* (groups: QuestionGroups, questionId: number) {
  let target: SnapshotQuestion | undefined;
  for (const group of groups) {
    for (const item of group.items) {
      if (item.question_id !== questionId) continue;
      if (target) return yield* invalid(`Duplicate question ID ${questionId} in snapshot.`);
      target = item;
    }
  }
  if (!target || questionId <= 0 || !Number.isSafeInteger(questionId) || target.question_type !== 8) {
    return yield* invalid(`Expected a type 8 program question for ID ${questionId}.`);
  }
  const count = programCount(target);
  if (count === null) return yield* invalid(`Invalid blank count for question ${questionId}.`);
  return { question: target, count };
});

const decodeTemplates = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      examId: Schema.Int,
      templates: Schema.Array(Schema.Struct({ questionId: Schema.Int, segments: Schema.Array(Schema.String) })),
    }),
  ),
);

const readTemplates = Effect.fn("features.exam.readTemplates")(function* (
  input: ShowExamInput,
  groups: QuestionGroups,
) {
  const templates = new Map<number, readonly string[]>();
  if (input.templates === undefined) return templates;
  const text = yield* readLocal(input.templates, "templates");
  const data = yield* decodeTemplates(text).pipe(
    Effect.mapError(() =>
      invalid("Invalid templates JSON: expected examId and templates with questionId and string segments."),
    ),
  );
  if (data.examId !== input.examId) return yield* invalid("Template exam ID does not match.");
  for (const { questionId, segments } of data.templates) {
    if (templates.has(questionId)) return yield* invalid(`Duplicate template for question ${questionId}.`);
    const { count } = yield* programTarget(groups, questionId);
    if (segments.length !== count + 1)
      return yield* invalid(`Expected ${count + 1} segments for question ${questionId}.`);
    templates.set(questionId, segments);
  }
  return templates;
});

const positionIssue = (question: SnapshotQuestion, count: number | null) => {
  if (count === null) return "Invalid blank count (expected 1–10000).";
  const answers = question.user_answer ?? [];
  const seen = new Set<number>();
  for (const [index, answer] of answers.entries()) {
    if (typeof answer !== typeof answers[0]) return "Ambiguous mixed answer positions.";
    const position = typeof answer === "string" ? index + 1 : answer.choice_id;
    if (position < 1 || position > count) return `Answer position ${position} out of range.`;
    if (seen.has(position)) return `Duplicate answer position ${position}.`;
    seen.add(position);
  }
  return null;
};

const codeBlock = (title: string) => {
  const fences = [...title.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)];
  const html = [...title.matchAll(/<(\/?)\b(pre|code)\b[^<>]*>/gi)];
  if (fences.length) {
    const [open, close] = fences;
    if (html.length || fences.length !== 2 || !open || !close || open[1] !== close[1] || close[2]?.trim()) return;
    const start = open.index + open[0].length;
    const code = title.slice(start, close.index).replace(/^(?:\r\n?|\n)/, "");
    const prompt = title.slice(0, open.index) + title.slice(close.index + close[0].length);
    return { code, prompt: prompt.trim() };
  }
  if (html.length) {
    const tags = html.map((match) => `${match[1]}${match[2]?.toLowerCase()}`).join(" ");
    if (!["pre /pre", "code /code", "pre code /code /pre"].includes(tags)) return;
    const open = html[0];
    const close = html.at(-1);
    if (!open || !close) return;
    const body = title.slice(open.index + open[0].length, close.index);
    const code = body.replace(/<br\s*\/?>/gi, "\n").replace(/<\/?(?:code|span)\b[^<>]*>/gi, "");
    if (/<\/?[a-z][^<>]*>/i.test(code)) return;
    const prompt = title.slice(0, open.index) + title.slice(close.index + close[0].length);
    return {
      code: decodeCodeText(code),
      prompt: decodeCodeText(prompt.replace(/<\/?(?:p|div|br)\b[^<>]*>/gi, "\n")).trim(),
    };
  }
  if (!/[(){};=]/.test(title) || /<\/?(?:p|div|span|br)\b/i.test(title)) return;
  return { code: title, prompt: "" };
};

const decodeCodeText = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replace(/&(?:apos|#39);/g, "'")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&");

const snapshotTemplate = ({ question_title: title, code: encoded }: SnapshotQuestion, count: number) => {
  if (encoded != null) {
    const source = Buffer.from(encoded, "base64").toString("utf8");
    if (Buffer.from(source, "utf8").toString("base64") !== encoded) return;
    const segments = source.split("@▁@", count + 2);
    if (segments.length !== count + 1 || !segments.some((part) => /\S/.test(part))) return;
    return { segments, prompt: title };
  }

  const block = codeBlock(title);
  if (!block) return;
  const { code, prompt } = block;
  const segments: string[] = [];
  let start = 0;
  const numbered = code.includes("[[");
  for (const match of code.matchAll(/\[\[(\d+)\]\]|(?<![\p{L}\p{N}_$])_{3,}(?![\p{L}\p{N}_$])/gu)) {
    if (segments.length >= count || (numbered ? match[1] !== String(segments.length + 1) : match[1] !== undefined))
      return;
    segments.push(code.slice(start, match.index));
    start = match.index + match[0].length;
  }
  if (segments.length !== count) return;
  segments.push(code.slice(start));
  if (segments.some((part) => part.includes("[[") || part.includes("]]")) || !segments.some((part) => /\S/.test(part)))
    return;
  return { segments, prompt };
};

const questionAnswers = (question: SnapshotQuestion, segments?: readonly string[]) => {
  if (question.question_type !== 8) return { answers: formatTextAnswers(question.user_answer) };
  const count = programCount(question);
  const issue = positionIssue(question, count);
  const answers = formatTextAnswers(issue ? null : question.user_answer);
  const extracted = !segments && count !== null ? snapshotTemplate(question, count) : undefined;
  const templateSource: "local" | "snapshot" | "missing" = segments ? "local" : extracted ? "snapshot" : "missing";
  return {
    answers,
    program: {
      templateSource,
      segments: segments ?? extracted?.segments ?? null,
      ...(extracted && { prompt: extracted.prompt }),
      blanks: Array.from({ length: count ?? 0 }, (_, index) => ({
        position: index + 1,
        answer: answers[index + 1]?.text ?? null,
      })),
      issue,
    },
  };
};

export type ShowExamView = {
  readonly questions: ReadonlyArray<{
    readonly number: number;
    readonly id: number;
    readonly type: string;
    readonly typeId: number;
    readonly score: string;
    readonly blankCount: number | null;
    readonly answers: Record<number, ExamTextAnswerView>;
    readonly program?: {
      readonly templateSource: "local" | "snapshot" | "missing";
      readonly prompt?: string;
      readonly segments: readonly string[] | null;
      readonly blanks: ReadonlyArray<{ readonly position: number; readonly answer: string | null }>;
      readonly issue: string | null;
    };
    readonly choices: Record<number, ExamChoiceView>;
    readonly status: number | null;
    readonly title: string;
  }>;
};

type ProgramInput = SnapshotInput & { readonly questionId: number };
type DraftInput = ProgramInput & {
  readonly stdin: Effect.Effect<string, AnswerInputError>;
  readonly out: string;
};
type VerifyInput = ProgramInput & { readonly draft: string };

const AnswerStrings = Schema.Array(Schema.String);
const DraftFile = Schema.Struct({ examId: Schema.Int, questionId: Schema.Int, answers: AnswerStrings });
type DraftFile = typeof DraftFile.Type;
const decodeDraft = Schema.decodeEffect(Schema.fromJsonString(DraftFile));
const decodeAnswers = Schema.decodeEffect(Schema.fromJsonString(AnswerStrings));

const readDraft = Effect.fn("features.exam.readDraft")(function* (path: string, input: ProgramInput, count: number) {
  const text = yield* readLocal(path, "draft");
  const data = yield* decodeDraft(text).pipe(Effect.mapError(() => invalid("Invalid draft JSON.")));
  if (data.examId !== input.examId || data.questionId !== input.questionId) {
    return yield* invalid("Draft exam or question ID does not match.");
  }
  if (data.answers.length !== count) return yield* invalid(`Expected ${count} draft answers.`);
  return data;
});

export type ComparisonView = {
  readonly examId: number;
  readonly questionId: number;
  readonly source: "local" | "snapshot";
  readonly matched: boolean;
  readonly blanks: ReadonlyArray<{ readonly position: number; readonly status: "match" | "missing" | "mismatch" }>;
};

const compareAnswers = (
  expected: DraftFile,
  source: ComparisonView["source"],
  actual: (index: number) => string | undefined,
): ComparisonView => {
  const blanks = expected.answers.map((answer, index) => {
    const value = actual(index);
    const status = value === undefined ? "missing" : value === answer ? "match" : "mismatch";
    return { position: index + 1, status } as const;
  });
  return {
    examId: expected.examId,
    questionId: expected.questionId,
    source,
    matched: blanks.every((blank) => blank.status === "match"),
    blanks,
  };
};

const draft: ExamFeatureShape["draft"] = Effect.fn("features.exam.draft")(function* (input) {
  const { groups } = yield* readSnapshot(input);
  const { count } = yield* programTarget(groups, input.questionId);
  const answers = yield* decodeAnswers(yield* input.stdin).pipe(
    Effect.mapError(() => invalid("Expected a JSON array of strings on stdin.")),
  );
  if (answers.length !== count) return yield* invalid(`Expected ${count} answers, got ${answers.length}.`);
  const data = { examId: input.examId, questionId: input.questionId, answers };
  yield* Effect.tryPromise({
    try: () => writeFile(input.out, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 }),
    catch: () =>
      invalid(`Cannot create draft: ${input.out}. Use a new writable path; existing files are never overwritten.`),
  });
  const raw = yield* readDraft(input.out, input, count);
  const view = compareAnswers(data, "local", (index) => raw.answers[index]);
  if (!view.matched) return yield* invalid("Local draft readback mismatch.");
  return { raw, view };
});

const verify: ExamFeatureShape["verify"] = Effect.fn("features.exam.verify")(function* (input) {
  const { raw, groups } = yield* readSnapshot(input);
  const { question, count } = yield* programTarget(groups, input.questionId);
  const issue = positionIssue(question, count);
  if (issue) return yield* invalid(issue);
  const expected = yield* readDraft(input.draft, input, count);
  const answers = formatTextAnswers(question.user_answer);
  return { raw, view: compareAnswers(expected, "snapshot", (index) => answers[index + 1]?.text) };
});

type SubmitExamInput = {
  readonly courseId: string;
  readonly examId: number;
  readonly login?: string | undefined;
  readonly commitMethod: number;
};

type AnswerQuestionInput = {
  readonly questionId: number;
  readonly exerciseChoiceId: number | ReadonlyArray<number>;
  readonly answerText: string | null;
  readonly login?: string | undefined;
};

type AnswerBlanksInput = {
  readonly questionId: number;
  readonly answers: ReadonlyArray<string>;
  readonly login?: string | undefined;
};

type ListExamsRaw = EducoderApiResponse<"Course", "exercises">;
type ExamInfoRaw = EducoderApiResponse<"Exam", "info">;
type ExamStartRaw = EducoderApiResponse<"Exam", "start">;
type ExamTimeRaw = EducoderApiResponse<"Exam", "time">;
type ExamBeginCommitRaw = EducoderApiResponse<"Exam", "beginCommit">;
type ExamCommitRaw = EducoderApiResponse<"Exam", "commit">;
type AnswerQuestionRaw = EducoderApiResponse<"Exam", "answer">;
type AnswerBlanksRaw = ReadonlyArray<AnswerQuestionRaw>;

type ListExamsView = {
  readonly total: number;
  readonly exams: Record<
    string,
    {
      readonly name: string;
      readonly author: string;
      readonly tips: string;
      readonly created: string;
      readonly time: number | null;
      readonly random: boolean;
      readonly locked: boolean;
      readonly screenOpen: boolean;
      readonly currentStatus: number;
      readonly exerciseStatus: number;
      readonly wholeStatus: number;
      readonly leftTime: string | null;
      readonly exerciseUserId: number;
      readonly commitMethod: string;
    }
  >;
};

type SubmitExamRaw = {
  readonly time: ExamTimeRaw;
  readonly preview: ExamBeginCommitRaw;
  readonly commit: ExamCommitRaw;
};

type SubmitExamView = {
  readonly submit: {
    readonly status: number;
    readonly message: string;
    readonly commitTime: string | null;
    readonly userExerciseTime: string | null;
    readonly leftTime: number | null;
    readonly studentLeftMinutes: number | null;
    readonly userEndTime: string | null;
    readonly unanswered: {
      readonly lab: number;
      readonly question: number;
      readonly oj: number;
    };
    readonly serverEndTime: string;
  };
};

type AnswerBlanksView = {
  readonly answers: ReadonlyArray<{
    readonly position: number;
    readonly status: number;
    readonly message: string;
  }>;
};

export type ExamFeatureShape = {
  readonly parseChoiceIds: (value: string) => Effect.Effect<ReadonlyArray<number>, AnswerInputError>;
  readonly list: FeatureWorkflow<ListExamsInput, ListExamsRaw, ListExamsView>;
  readonly getInfo: FeatureWorkflow<ExamInput, ExamInfoRaw, ExamInfoRaw>;
  readonly start: FeatureWorkflow<ExamInput, ExamStartRaw, ExamStartRaw>;
  readonly show: FeatureWorkflow<ShowExamInput, ExamStartRaw, ShowExamView, AnswerInputError>;
  readonly draft: FeatureWorkflow<DraftInput, DraftFile, ComparisonView, AnswerInputError>;
  readonly verify: FeatureWorkflow<VerifyInput, ExamStartRaw, ComparisonView, AnswerInputError>;
  readonly submit: FeatureWorkflow<SubmitExamInput, SubmitExamRaw, SubmitExamView>;
  readonly answer: FeatureWorkflow<AnswerQuestionInput, AnswerQuestionRaw, AnswerQuestionRaw>;
  readonly answerBlanks: FeatureWorkflow<AnswerBlanksInput, AnswerBlanksRaw, AnswerBlanksView>;
};

export class ExamFeature extends Context.Service<ExamFeature, ExamFeatureShape>()(
  "open-educoder/services/features/ExamFeature",
) {
  public static readonly layer = Layer.effect(
    ExamFeature,
    Effect.gen(function* () {
      const ctx = yield* AppContext;
      const educoder = yield* EducoderApi;

      const resolveLogin = Effect.fn("features.exam.resolveLogin")(function* (login?: string | undefined) {
        if (login !== undefined) {
          return login;
        }

        const user = yield* ctx.user;

        return user.login;
      });

      const saveAnswer = (
        login: string,
        input: {
          readonly questionId: number;
          readonly exerciseChoiceId: number | ReadonlyArray<number>;
          readonly answerText: string | null;
        },
      ) =>
        educoder.Exam.answer({
          params: {
            questionId: input.questionId,
          },
          query: {
            zzud: login,
          },
          payload: {
            questionId: input.questionId,
            exercise_choice_id: input.exerciseChoiceId,
            answer_text: input.answerText,
          },
        });

      const parseChoiceIds: ExamFeatureShape["parseChoiceIds"] = Effect.fn("features.exam.parseChoiceIds")(
        function* (value) {
          const parts = value.split(",").map((item) => item.trim());
          const parsed = parts.map((item) => Number(item));

          if (
            parts.length === 0 ||
            parts.some((item) => item.length === 0) ||
            parsed.some((item) => !Number.isInteger(item))
          ) {
            return yield* new AnswerInputError({
              message: "Provide choice-ids as a comma-separated list of integers.",
            });
          }

          return parsed;
        },
      );

      const list: ExamFeatureShape["list"] = Effect.fn("features.exam.list")(function* (input) {
        const login = yield* resolveLogin(input.login);
        const raw = yield* educoder.Course.exercises({
          params: {
            courseId: input.courseId,
          },
          query: {
            coursesId: input.courseId,
            limit: input.limit,
            type: input.type,
            id: input.courseId,
            page: input.page,
            zzud: login,
          },
        });

        return {
          raw,
          view: {
            total: raw.total_count,
            exams: Object.fromEntries(
              raw.exercises.map((exam) => [
                exam.id,
                {
                  name: exam.exercise_name,
                  author: exam.author ?? "",
                  tips: (exam.exercise_tips ?? []).join(", "),
                  created: exam.created_at,
                  time: exam.time ?? null,
                  random: exam.is_random,
                  locked: exam.is_locked,
                  screenOpen: exam.screen_open,
                  currentStatus: exam.current_status,
                  exerciseStatus: exam.exercise_status,
                  wholeStatus: exam.whole_exercise_status,
                  leftTime: exam.exercise_left_time ?? null,
                  exerciseUserId: exam.exercise_user_id,
                  commitMethod: exam.commit_method ?? "",
                },
              ]),
            ),
          },
        };
      });

      const getInfo: ExamFeatureShape["getInfo"] = Effect.fn("features.exam.info")(function* (input) {
        const login = yield* resolveLogin(input.login);
        const raw = yield* educoder.Exam.info(makeExamRequest(input.courseId, input.examId, login));

        if (raw.status !== 0) {
          return yield* new ExamAccessError({ status: raw.status, message: raw.message });
        }

        return {
          raw,
          view: raw,
        };
      });

      const start: ExamFeatureShape["start"] = Effect.fn("features.exam.start")(function* (input) {
        const login = yield* resolveLogin(input.login);
        const raw = yield* educoder.Exam.start(makeExamRequest(input.courseId, input.examId, login));

        const status = raw.status ?? 0;

        if (status !== 0) {
          return yield* new ExamAccessError({ status, message: raw.message ?? "" });
        }

        return {
          raw,
          view: raw,
        };
      });

      const show: ExamFeatureShape["show"] = Effect.fn("features.exam.show")(function* (input) {
        const { raw, groups } = yield* readSnapshot(input);
        const templates = yield* readTemplates(input, groups);
        const questions = groups.flatMap((questionType) =>
          questionType.items.map((question) => {
            const choices = question.question_choices ?? [];

            return {
              number: question.question_num,
              id: question.question_id,
              type: questionType.name,
              typeId: question.question_type,
              score: question.question_score,
              blankCount: question.multi_count ?? null,
              ...questionAnswers(question, templates.get(question.question_id)),
              choices: formatChoices(choices, input.withChoiceContent),
              status: question.ques_status ?? null,
              title: question.question_title,
            };
          }),
        );
        const view = {
          questions,
        };

        return {
          raw,
          view,
        };
      });

      const submit: ExamFeatureShape["submit"] = Effect.fn("features.exam.submit")(function* (input) {
        const login = yield* resolveLogin(input.login);
        const examRequest = makeExamRequest(input.courseId, input.examId, login);
        const time = yield* educoder.Exam.time(examRequest);
        const preview = yield* educoder.Exam.beginCommit(makeBeginCommitRequest(input.examId, login));
        const commit = yield* educoder.Exam.commit(makeCommitRequest(input.examId, login, input.commitMethod));
        const raw = {
          time,
          preview,
          commit,
        };

        return {
          raw,
          view: {
            submit: {
              status: commit.status,
              message: commit.message,
              commitTime: commit.data?.commit_time ?? null,
              userExerciseTime: commit.data?.user_exercise_time ?? null,
              leftTime: time.left_time ?? null,
              studentLeftMinutes: time.student_left_minutes ?? null,
              userEndTime: time.user_end_time ?? null,
              unanswered: {
                lab: preview.shixun_undo,
                question: preview.question_undo,
                oj: preview.oj_undo,
              },
              serverEndTime: preview.end_time,
            },
          },
        };
      });

      const answer: ExamFeatureShape["answer"] = Effect.fn("features.exam.answer")(function* (input) {
        const login = yield* resolveLogin(input.login);
        const raw = yield* saveAnswer(login, input);

        return {
          raw,
          view: raw,
        };
      });

      const answerBlanks: ExamFeatureShape["answerBlanks"] = Effect.fn("features.exam.answerBlanks")(function* (input) {
        if (input.answers.length < 1) {
          return yield* new AnswerInputError({
            message: "Provide at least one blank answer.",
          });
        }

        const login = yield* resolveLogin(input.login);
        const raw = yield* Effect.forEach(input.answers, (answerText, index) =>
          saveAnswer(login, {
            questionId: input.questionId,
            exerciseChoiceId: index + 1,
            answerText,
          }),
        );

        return {
          raw,
          view: {
            answers: raw.map((response, index) => ({
              position: index + 1,
              status: response.status,
              message: response.message,
            })),
          },
        };
      });

      return ExamFeature.of({
        parseChoiceIds,
        list,
        getInfo,
        start,
        show,
        draft,
        verify,
        submit,
        answer,
        answerBlanks,
      });
    }),
  );
}
