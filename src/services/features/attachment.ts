import { mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";

import { Context, Data, Effect, Exit, Layer, Stream } from "effect";
import { Cookies, HttpClient, type HttpClientResponse } from "effect/unstable/http";

import { AppConfig } from "../config/index.js";
import { AppContext } from "../context/index.js";
import { makeEducoderHeaders, resolveEducoderSite } from "../educoder-api/headers.js";
import { CommonAssignmentFeature } from "./assignments/common.js";
import { LabAssignmentFeature } from "./assignments/lab.js";
import { ExamFeature } from "./exam.js";
import { type FeatureWorkflow, canSubmitHomework, commandId, matchesHomework, validTarget } from "./shared.js";

export type AttachmentSource = {
  source: "common" | "lab" | "exam";
  courseId: string;
  targetId: string;
  taskId?: string | undefined;
  allowStart: boolean;
};

export type AttachmentItem = {
  index: number;
  id: number | null;
  title: string;
  size: string | null;
  origin: "attachment" | "description" | "challenge" | "exam" | "question";
  questionId: number | null;
  downloadable: boolean;
};

export type AttachmentList = {
  source: AttachmentSource["source"];
  courseId: string;
  targetId: string;
  taskId: string | null;
  mustFile: boolean | null;
  canSubmit: boolean | null;
  attachments: readonly AttachmentItem[];
  hints: readonly string[];
};

export type AttachmentDownload = { files: readonly { index: number; path: string; bytes: number }[] };

export type AttachmentFeatureShape = {
  list: FeatureWorkflow<AttachmentSource, AttachmentList, AttachmentList, AttachmentError>;
  download: FeatureWorkflow<
    AttachmentSource & { index?: number | undefined; all: boolean; dir: string },
    AttachmentDownload,
    AttachmentDownload,
    AttachmentError
  >;
};

export class AttachmentError extends Data.TaggedError("AttachmentError")<{
  readonly code: "INPUT" | "START_REQUIRED" | "SOURCE" | "NO_FILES" | "UNAVAILABLE" | "HTTP" | "CONTENT" | "WRITE";
  readonly message: string;
  readonly hint: string;
}> {}

function* extractLinks(text: string, base: string): Generator<{ url: URL | null; title: string }> {
  const extensions = /\.(?:pptx?|docx?|xlsx?|pdf|zip|rar|7z|txt|csv)$/i;
  const entities = (value: string) =>
    value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
      const name = entity.slice(1, -1).toLowerCase();
      if (name === "amp") return "&";
      if (name === "lt") return "<";
      if (name === "gt") return ">";
      if (name === "quot") return '"';
      if (name === "apos") return "'";
      const code = name.startsWith("#x") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
    });
  const cleanText = (value: string) =>
    entities(value.replace(/<[^>]*>/g, "").replace(/\\([\\`*_{}\[\]()#+.!<>-])/g, "$1")).trim();
  const candidate = (address: string, label: string) => {
    const url = parseUrl(entities(address), base);
    const segment = url?.pathname.split("/").pop() ?? "";
    let filename = segment;
    try {
      filename = decodeURIComponent(segment);
    } catch {}
    const name = cleanText(label);
    if (!extensions.test(name) && !extensions.test(filename)) return null;
    const title = safeTitle(extensions.test(name) ? name : filename);
    return { url, title };
  };
  const markdown = (start: number) => {
    let end = start + 1;
    let depth = 1;
    for (; end < text.length && depth; end++) {
      const ch = text[end];
      if (ch === "\\") {
        end++;
        continue;
      }
      if (ch === "[") depth++;
      else if (ch === "]") depth--;
      else if (ch === "\n") return null;
    }
    if (depth || text[end] !== "(") return null;
    const label = text.slice(start + 1, end - 1);
    let pos = end + 1;
    while (text[pos] === " " || text[pos] === "\t") pos++;
    let address = "";
    if (text[pos] === "<") {
      const begin = ++pos;
      while (pos < text.length && text[pos] !== ">" && text[pos] !== "\n") {
        if (text[pos] === "\\") pos++;
        pos++;
      }
      if (text[pos] !== ">") return null;
      address = text.slice(begin, pos++);
    } else {
      const begin = pos;
      let nesting = 0;
      while (pos < text.length) {
        const ch = text[pos];
        if (ch === "\\") {
          pos += 2;
          continue;
        }
        if (ch === "(") nesting++;
        else if (ch === ")") {
          if (!nesting) break;
          nesting--;
        } else if (/\s/.test(ch ?? "")) break;
        pos++;
      }
      if (nesting) return null;
      address = text.slice(begin, pos);
    }
    if (!address) return null;
    let spaced = false;
    while (text[pos] === " " || text[pos] === "\t") {
      spaced = true;
      pos++;
    }
    if (spaced && (text[pos] === '"' || text[pos] === "'" || text[pos] === "(")) {
      const closer = text[pos] === "(" ? ")" : text[pos];
      pos++;
      while (pos < text.length && text[pos] !== closer && text[pos] !== "\n") {
        if (text[pos] === "\\") pos++;
        pos++;
      }
      if (text[pos] !== closer) return null;
      pos++;
      while (text[pos] === " " || text[pos] === "\t") pos++;
    }
    if (text[pos] !== ")") return null;
    return { end: pos + 1, address: address.replace(/\\([\\()<> ])/g, "$1"), label };
  };
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (
      (ch === "`" || ch === "~") &&
      (i === 0 || text[i - 1] === "\n" || /^ {0,3}$/.test(text.slice(text.lastIndexOf("\n", i - 1) + 1, i)))
    ) {
      const run = text.slice(i).match(/^(`{3,}|~{3,})/);
      if (run) {
        const fence = run[0];
        const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},} *\\r?` + "$", "m");
        const lineEnd = text.indexOf("\n", i + fence.length);
        if (lineEnd < 0) break;
        const rest = text.slice(lineEnd + 1);
        const match = closing.exec(rest);
        if (!match) break;
        i = lineEnd + 1 + match.index + match[0].length;
        continue;
      }
    }
    if (ch === "`") {
      let end = i + 1;
      while (text[end] === "`") end++;
      const ticks = text.slice(i, end);
      let close = text.indexOf(ticks, end);
      while (close >= 0 && (text[close - 1] === "`" || text[close + ticks.length] === "`"))
        close = text.indexOf(ticks, close + ticks.length);
      if (close >= 0) {
        i = close + ticks.length;
        continue;
      }
      i = end;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "!" && text[i + 1] === "[") {
      const image = markdown(i + 1);
      if (image) {
        i = image.end;
        continue;
      }
    }
    if (ch === "[") {
      const link = markdown(i);
      if (link) {
        const item = candidate(link.address, link.label);
        if (item) yield item;
        i = link.end;
        continue;
      }
    }
    if (ch === "<" && !/^<https?:\/\//i.test(text.slice(i))) {
      const code = /^<(code|pre)\b[^>]*>[\s\S]*?<\/\1\s*>/i.exec(text.slice(i));
      if (code) {
        i += code[0].length;
        continue;
      }
      const tag = /^<([a-z][\w:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(text.slice(i));
      if (tag) {
        const opening = tag[0];
        if (tag[1]?.toLowerCase() === "a") {
          const closing = /<\/a\s*>/i.exec(text.slice(i + opening.length));
          if (closing) {
            const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/i.exec(opening);
            const address = href?.[1] ?? href?.[2] ?? href?.[3];
            if (address) {
              const item = candidate(address, text.slice(i + opening.length, i + opening.length + closing.index));
              if (item) yield item;
            }
            i += opening.length + closing.index + closing[0].length;
            continue;
          }
        }
        i += opening.length;
        continue;
      }
    }
    if ((ch === "h" || ch === "H") && /^https?:\/\//i.test(text.slice(i))) {
      const match = /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(i));
      if (match) {
        let address = match[0].replace(/[.,!?;:，。！？；：、）】》]+$/u, "");
        while (address.endsWith(")") && (address.match(/\)/g)?.length ?? 0) > (address.match(/\(/g)?.length ?? 0))
          address = address.slice(0, -1);
        const item = candidate(address, "");
        if (item) yield item;
        i += match[0].length;
        continue;
      }
    }
    i++;
  }
}

type Candidate = { item: AttachmentItem; url: URL | null; fallback: string };

const failure = (code: AttachmentError["code"], reason: string, hint: string) =>
  new AttachmentError({ code, message: `[${code}] ${reason} ${hint}`, hint });

const retryList = "请核对来源、课程和目标 ID，重新运行 attachments list 确认编号范围。";
const checkWeb = "请用网页核对文件及下载权限。";
const sourceError = (error: unknown) => {
  const e = error as { status?: number; rawResponse?: { status: number }; reason?: { response?: { status: number } } };
  const status = e?.status ?? e?.rawResponse?.status ?? e?.reason?.response?.status;
  return failure("SOURCE", `读取附件来源失败${Number.isInteger(status) ? `（状态 ${status}）` : ""}。`, checkWeb);
};

const parseUrl = (value: string, base: string) => {
  const url = value.trim() ? URL.parse(value.trim(), base) : null;
  if (url) url.hash = "";
  return url;
};

const allowed = (url: URL, origin: string) =>
  !url.username &&
  !url.password &&
  (url.protocol === "https:" || url.protocol === "http:") &&
  (url.origin === origin ||
    (url.protocol === "https:" && !url.port && /(?:^|\.)(?:educoder\.net|aliyuncs\.com)$/.test(url.hostname)));

const safeTitle = (value: string) => (/(?:https?:)?\/\/|[?&][^\s=]+=|signature=/i.test(value) ? "" : value.trim());

const hintsFor = ({
  source,
  courseId,
  targetId,
  taskId,
  attachments,
  mustFile,
  canSubmit,
}: Omit<AttachmentList, "hints">) => {
  const course = commandId(courseId, "COURSE_ID");
  const target = commandId(targetId, "TARGET_ID");
  const flags = taskId ? ` --task-id ${commandId(taskId, "TASK_ID")}` : source === "exam" ? " --allow-start" : "";
  const hints: string[] = [];
  const first = attachments.find((item) => item.downloadable);
  if (first)
    hints.push(
      `open-educoder attachments download ${course} ${target} --source ${source}${flags} --index ${first.index}`,
    );
  if (attachments.some((item) => !item.downloadable)) hints.push(`部分附件缺少有效地址或主机不受信任。${checkWeb}`);
  if (!attachments.length)
    hints.push("当前可见内容未识别到附件。若网页有文件，请通过网页下载并提供脱敏请求/响应片段。");
  if (source === "common") {
    if (mustFile) hints.push("必须上传相关附件。");
    const cmd = "open-educoder assignments common";
    if (canSubmit === false) hints.push(`当前不可提交，请核对作业详情和剩余提交次数：${cmd} info ${target}`);
    else
      hints.push(
        `先核对命名和格式：${cmd} info ${target}`,
        `取得用户明确授权后直接提交，不要先单独上传：${cmd} submit ${course} ${target} "./报告.pdf" --description "作业简介"`,
        `用返回的 work_id 核对：${cmd} submission ${course} ${target} WORK_ID`,
      );
  } else hints.push("只识别当前可见文件，独立上传不会绑定到实训或考试。");
  return hints;
};

const writeError = (error: unknown, leftover?: string) => {
  const code = (error as NodeJS.ErrnoException).code ?? "EIO";
  return failure(
    "WRITE",
    `文件写入失败（${code}）。${leftover ? `清理失败，残留路径：${leftover}` : ""}`,
    "请检查权限或更换 --dir。",
  );
};

const saveFile = Effect.fn("features.attachment.saveFile")(function* (
  response: HttpClientResponse.HttpClientResponse,
  dir: string,
  { item, fallback }: Candidate,
) {
  const invalid = failure("CONTENT", "内容为空、不完整或疑似错误页面。", "请用网页检查下载权限，确认不是预览页。");
  const type = response.headers["content-type"] ?? "";
  if (/(?:\/|\+)(?:html|json|xml)\s*(?:;|$)/i.test(type)) return yield* invalid;
  const acquire = Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true });
      const root = await realpath(dir);
      let name =
        item.title
          .split(/[\\/]/)
          .pop()
          ?.replace(/[<>:"|?*\p{Cc}\p{Bidi_Control}]/gu, "_")
          .replace(/[ .]+$/, "") || fallback;
      if (/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d¹²³]) *(?:\.|$)/i.test(name)) name = `_${name}`;
      const parsed = path.parse(name);
      for (let n = 1; ; n++) {
        const file = path.resolve(root, n === 1 ? name : `${parsed.name} (${n})${parsed.ext}`);
        if (path.dirname(file) !== root) throw new Error();
        try {
          return { file, handle: await open(file, "wx", 0o600) };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
    },
    catch: (error) => writeError(error),
  });
  return yield* Effect.acquireUseRelease(
    acquire,
    ({ file, handle }) =>
      Effect.gen(function* () {
        let bytes = 0;
        const prefix = Buffer.alloc(512);
        yield* response.stream.pipe(
          Stream.mapError(() => failure("HTTP", "下载流中断。", checkWeb)),
          Stream.runForEach((chunk) =>
            Effect.tryPromise({
              try: async () => {
                if (bytes < prefix.length) prefix.set(chunk.subarray(0, prefix.length - bytes), bytes);
                for (let offset = 0; offset < chunk.length;) {
                  const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
                  if (!bytesWritten) throw new Error();
                  bytes += bytesWritten;
                  offset += bytesWritten;
                }
              },
              catch: (error) => writeError(error),
            }).pipe(Effect.uninterruptible),
          ),
        );
        const length = response.headers["content-length"] ?? "";
        const encoding = response.headers["content-encoding"]?.toLowerCase();
        if (
          !bytes ||
          ((!encoding || encoding === "identity") && /^\d+$/.test(length) && Number(length) !== bytes) ||
          /<(?:!doctype\s+html|html|head|body|form|error)\b/i.test(
            prefix.toString("utf8", 0, Math.min(bytes, prefix.length)),
          )
        )
          return yield* invalid;
        return { index: item.index, path: file, bytes };
      }),
    ({ file, handle }, exit) =>
      Effect.gen(function* () {
        const closed = yield* Effect.exit(
          Effect.tryPromise({ try: () => handle.close(), catch: (error) => writeError(error) }),
        );
        if (Exit.isFailure(exit) || Exit.isFailure(closed))
          yield* Effect.tryPromise({ try: () => unlink(file), catch: (error) => writeError(error, file) });
        return yield* closed;
      }),
  );
});
export class AttachmentFeature extends Context.Service<AttachmentFeature, AttachmentFeatureShape>()(
  "open-educoder/services/features/AttachmentFeature",
) {
  public static readonly layer = Layer.effect(
    AttachmentFeature,
    Effect.gen(function* () {
      const common = yield* CommonAssignmentFeature;
      const lab = yield* LabAssignmentFeature;
      const exam = yield* ExamFeature;
      const ctx = yield* AppContext;
      const config = yield* AppConfig;
      const client = yield* HttpClient.HttpClient;
      const origin = new URL(ctx.url).origin;

      const resolve = Effect.fn("features.attachment.resolve")(function* (input: AttachmentSource) {
        const { source, courseId, targetId, taskId, allowStart } = input;
        if (
          !validTarget(courseId, targetId) ||
          (taskId !== undefined && (source !== "lab" || !taskId.trim())) ||
          (allowStart && source !== "exam")
        ) {
          return yield* failure(
            "INPUT",
            "请提供课程、正整数目标 ID；--task-id 仅用于实训，--allow-start 仅用于考试。",
            retryList,
          );
        }
        const candidates: Candidate[] = [];
        let mustFile: boolean | null = null;
        let canSubmit: boolean | null = null;
        const seen = new Set<string>();
        const add = (
          url: URL | null,
          title: string,
          kind: AttachmentItem["origin"],
          questionId: number | null,
          id: number | null = null,
          size: string | null = null,
          sub?: string | null,
        ) => {
          if (url && kind !== "attachment" && seen.has(url.href)) return;
          if (url) seen.add(url.href);
          const index = candidates.length + 1;
          const fallback = `attachment-${index}${sub && /^[a-z0-9]+$/i.test(sub) ? `.${sub}` : ""}`;
          const item = {
            index,
            id,
            title: safeTitle(title) || fallback,
            size,
            origin: kind,
            questionId,
            downloadable: !!url && allowed(url, origin),
          };
          candidates.push({ item, url, fallback });
        };
        const scan = (
          text: string | null | undefined,
          kind: AttachmentItem["origin"],
          questionId: number | null = null,
        ) => {
          if (!text) return;
          for (const { url, title } of extractLinks(text, ctx.url)) add(url, title, kind, questionId);
        };
        if (source === "exam") {
          if (!allowStart)
            return yield* failure(
              "START_REQUIRED",
              "进入考试可能开始计时。",
              `请先检查 open-educoder exams info ${commandId(courseId, "COURSE_ID")} ${targetId}，询问用户并取得授权后才可使用 --allow-start。`,
            );
          const { raw } = yield* exam.start({ courseId, examId: Number(targetId) }).pipe(Effect.mapError(sourceError));
          if (raw.exercise?.id !== Number(targetId) || !raw.exercise_question_types)
            return yield* failure("SOURCE", "试卷不完整或考试 ID 不匹配。", checkWeb);
          scan(raw.exercise.exercise_description, "exam");
          for (const group of raw.exercise_question_types) {
            for (const q of group.items) {
              seen.clear();
              scan(q.question_title, "question", q.question_id);
              for (const choice of q.question_choices ?? []) scan(choice.choice_text, "question", q.question_id);
            }
          }
        } else {
          const { raw } = yield* common.getInfo({ homeworkId: targetId }).pipe(Effect.mapError(sourceError));
          if (!matchesHomework(courseId, targetId, raw))
            return yield* failure("SOURCE", "课程或作业 ID 不匹配。", retryList);
          mustFile = raw.must_file ?? null;
          canSubmit = canSubmitHomework(raw);
          for (const file of raw.attachments ?? []) {
            const url = parseUrl(file.download_url?.trim() || file.url || "", ctx.url);
            add(url, file.title ?? "", "attachment", null, file.id ?? null, file.filesize ?? null, file.file_sub);
          }
          scan(raw.description, "description");
          if (taskId) {
            const { raw: task } = yield* lab
              .getTask({ courseId, homeworkId: targetId, taskId })
              .pipe(Effect.mapError(sourceError));
            if (
              (task.homework_common_id != null && task.homework_common_id !== Number(targetId)) ||
              (task.game.identifier != null && task.game.identifier !== taskId)
            )
              return yield* failure("SOURCE", "作业或关卡 ID 不匹配。", retryList);
            scan(task.challenge.task_pass, "challenge");
          }
        }
        return { candidates, mustFile, canSubmit };
      });

      const list: AttachmentFeatureShape["list"] = Effect.fn("features.attachment.list")(
        function* (input) {
          const { candidates, mustFile, canSubmit } = yield* resolve(input);
          const data = {
            source: input.source,
            courseId: input.courseId,
            targetId: input.targetId,
            taskId: input.taskId ?? null,
            mustFile,
            canSubmit,
            attachments: candidates.map(({ item }) => item),
          };
          const result = { ...data, hints: hintsFor(data) };
          return { raw: result, view: result };
        },
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );

      const http = HttpClient.withScope(client);
      const fetchFile = Effect.fn("features.attachment.fetchFile")(function* (candidate: Candidate, dir: string) {
        if (!candidate.url || !candidate.item.downloadable)
          return yield* failure("UNAVAILABLE", candidate.url ? "下载地址不受信任。" : "缺少有效下载地址。", checkWeb);
        let url = candidate.url;
        let authenticated = candidate.item.origin === "attachment";
        for (let hop = 0; ; hop++) {
          const target = url;
          authenticated &&= target.origin === origin;
          const result = yield* Effect.scoped(
            Effect.gen(function* () {
              const headers: Record<string, string> = { "Accept-Encoding": "identity" };
              if (authenticated) {
                const account = (yield* config.read.pipe(Effect.mapError(sourceError))).account[ctx.account];
                if (account?.url.origin === origin) {
                  Object.assign(
                    headers,
                    makeEducoderHeaders("GET", account.cookies, resolveEducoderSite(account.url)),
                    {
                      Cookie: Cookies.toCookieHeader(account.cookies),
                    },
                  );
                }
              }
              headers["Accept"] = "*/*";
              const response = yield* http
                .get(target.href, { headers })
                .pipe(Effect.mapError(() => failure("HTTP", "下载请求失败。", checkWeb)));
              const { status } = response;
              if ([301, 302, 303, 307, 308].includes(status)) {
                const next = parseUrl(response.headers["location"] ?? "", target.href);
                if (
                  hop >= 5 ||
                  !next ||
                  !allowed(next, origin) ||
                  (target.protocol === "https:" && next.protocol !== "https:")
                )
                  return yield* failure("HTTP", "重定向无效、过多或目标主机不受信任。", checkWeb);
                return next;
              }
              if (status !== 200)
                return yield* failure(
                  "HTTP",
                  `下载失败（HTTP ${status}）。`,
                  status === 401 || status === 403 ? "请检查账号权限，重新列出附件获取新地址。" : checkWeb,
                );
              return yield* saveFile(response, dir, candidate);
            }),
          );
          if (!(result instanceof URL)) return result;
          url = result;
        }
      });

      const download: AttachmentFeatureShape["download"] = Effect.fn("features.attachment.download")(
        function* (input) {
          const { index, all, dir } = input;
          if (
            all === (index !== undefined) ||
            (index !== undefined && (!Number.isSafeInteger(index) || index < 1)) ||
            !dir.trim()
          )
            return yield* failure("INPUT", "请选择 --index 正整数或 --all 其中之一，目录不能为空。", retryList);
          const { candidates } = yield* resolve(input);
          if (!candidates.length) return yield* failure("NO_FILES", "当前可见内容未识别到附件。", retryList);
          if (index !== undefined && index > candidates.length)
            return yield* failure("INPUT", `编号范围为 1–${candidates.length}。`, retryList);
          const files: AttachmentDownload["files"][number][] = [];
          for (const candidate of index === undefined ? candidates : [candidates[index - 1]!]) {
            const file = yield* fetchFile(candidate, dir).pipe(
              Effect.timeoutOrElse({
                duration: "120 seconds",
                orElse: () => Effect.fail(failure("HTTP", "下载超时。", checkWeb)),
              }),
              Effect.mapError((error) => {
                const hint = all
                  ? `${error.hint} 已完成编号：${files.map((file) => file.index).join(", ") || "无"}。请用 --index 处理剩余附件。`
                  : error.hint;
                return new AttachmentError({
                  code: error.code,
                  message: `附件 #${candidate.item.index} ${error.message.replace(error.hint, hint)}`,
                  hint,
                });
              }),
            );
            files.push(file);
          }
          const result = { files };
          return { raw: result, view: result };
        },
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
      return AttachmentFeature.of({ list, download });
    }),
  );
}
