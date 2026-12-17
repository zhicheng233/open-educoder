import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const answers = ["\r\n  foo\r\n", '"quote"', "\\path\\", "", "  \t ", " six ", "七", "8", "9", "10"];
const positions = answers.map((answer_text, i) => ({ choice_id: i + 1, answer_text })).reverse();
const program = {
  question_num: 1,
  question_id: 801,
  question_title: "Alpha",
  question_type: 8,
  question_score: "10",
  multi_count: 10,
  user_answer: positions,
};
const second = { ...program, question_id: 802, question_num: 2, question_title: "Beta", user_answer: ["", "two"] };
const ordinary = {
  question_id: 301,
  question_num: 3,
  question_title: "Existing",
  question_type: 3,
  question_score: "1",
  multi_count: 1,
  user_answer: ["keep"],
  question_choices: [{ choice_id: 22, choice_position: 1, choice_text: "Visible choice", user_answer_boolean: true }],
};
const exam = {
  exercise: { id: 42, exercise_name: "Fixture" },
  exercise_question_types: [
    { name: "Program", items: [program, second] },
    { name: "Other", items: [ordinary] },
  ],
};
const segments = ["function demo() {\r\n  call(", ...Array(9).fill(", "), ");\r\n}\n  "];
const template = { questionId: 801, segments };
const show = ["show", "DEMO", "42", "--snapshot", "exam.json"];
const draft = ["draft", "42", "801", "--snapshot", "exam.json", "--out", "draft.json", "--stdin"];
const verify = ["verify", "42", "801", "--snapshot", "exam.json", "--draft", "draft.json"];
const draftFile = { examId: 42, questionId: 801, answers };

async function fixture(t, routes = new Map()) {
  const root = await mkdtemp(path.join(tmpdir(), "exam-offline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = (file, data) => writeFile(path.join(root, file), typeof data === "string" ? data : JSON.stringify(data));
  await put("exam.json", exam);
  const requests = [];
  const server = createServer((req, res) => {
    const key = `${req.method} ${new URL(req.url, url).pathname}`;
    requests.push(key);
    if (!routes.has(key)) return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(routes.get(key)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    assert.deepEqual(requests, [...routes.keys()]);
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/proxy/i.test(key)));
  const run = async (args, input = "", failure) => {
    const result = promisify(execFile)(
      process.execPath,
      [path.resolve("dist/index.mjs"), "--config", path.join(root, "config"), "--url", url, "exams", ...args],
      { env, cwd: root, timeout: 20000 },
    );
    if (input !== null) result.child.stdin.end(input);
    if (failure) {
      await assert.rejects(result, (error) => {
        assert.ok(error.code > 0, error.message);
        assert.match(error.stdout + error.stderr, failure);
        return true;
      });
      return;
    }
    return result;
  };
  const json = async (args, input) => JSON.parse((await run([...args, "--json"], input)).stdout);
  return { root, run, put, json };
}

test("show requires a successful matching snapshot with questions and never starts an attempt", async (t) => {
  const { run, put } = await fixture(t);
  await run(show.slice(0, 3), "", /Missing required flag: --snapshot/i);
  for (const [bad, message] of [
    ["{", /invalid snapshot/i],
    [{ ...exam, status: 409 }, /409/],
    [{ ...exam, exercise: { id: 99, exercise_name: "Other" } }, /Snapshot exam ID/i],
    [{ exercise: exam.exercise }, /question groups/i],
    [{ ...exam, exercise_question_types: [] }, /question groups/i],
    [{ ...exam, exercise_question_types: [{ name: "Empty", items: [] }] }, /question groups/i],
  ]) {
    await put("exam.json", bad);
    await run(show, "", message);
  }
});

test("show renders ordered blanks and partial templates independently of choices", async (t) => {
  const { run, put, json } = await fixture(t);
  const { questions } = await json(show);
  assert.deepEqual(
    questions[0].program.blanks,
    answers.map((answer, i) => ({ position: i + 1, answer })),
  );
  assert.equal(questions[0].program.templateSource, "missing");
  assert.equal(questions[0].program.segments, null);
  assert.equal(questions[1].program.blanks[0].answer, "");
  assert.equal(questions[1].program.blanks[2].answer, null);
  assert.equal(questions[2].answers[1].text, "keep");
  assert.deepEqual(questions[2].choices[1], { id: 22, selected: true });
  assert.equal(questions[2].program, undefined);
  await put("templates.json", { examId: 42, templates: [template] });
  const args = [...show, "--templates", "templates.json"];
  const { stdout } = await run(args);
  assert.ok(
    stdout.includes(
      "function demo() {\r\n  call([[1]], [[2]], [[3]], [[4]], [[5]], [[6]], [[7]], [[8]], [[9]], [[10]]);\r\n}\n  ",
    ),
  );
  assert.match(stdout, /Beta \(10 blanks\)[\s\S]*当前快照未提供可识别模板/);
  assert.doesNotMatch(stdout, /Visible choice/);
  const detailed = await json([...args, "--with-choice-content"]);
  assert.equal(detailed.questions[0].program.templateSource, "local");
  assert.deepEqual(detailed.questions[0].program.segments, segments);
  assert.deepEqual(detailed.questions[1], questions[1]);
  assert.equal(detailed.questions[2].choices[1].text, "Visible choice");
  const beta = { questionId: 802, segments: segments.with(0, "beta(") };
  await put("templates.json", { examId: 42, templates: [beta, template] });
  const both = await json(args.with(0, "H"));
  assert.deepEqual(both.questions[0].program.segments, segments);
  assert.deepEqual(both.questions[1].program.segments, beta.segments);
});

test("show extracts only unambiguous program templates from snapshot titles", async (t) => {
  const { put, json, run } = await fixture(t);
  const numbered = Array.from({ length: 10 }, (_, i) => `[[${i + 1}]]`);
  const fencedSegments = ["function demo() {\r\n  return ", ...Array(9).fill(" + "), ";\r\n}\r\n"];
  const fencedCode =
    fencedSegments
      .slice(0, -1)
      .map((part, i) => part + numbered[i])
      .join("") + fencedSegments[10];
  const htmlSegments = ["if (a < b && c) {\n  call(", ...Array(9).fill(", "), ");\n}"];
  const htmlCode = `if (a &lt; b &amp;&amp; c) {<br>  call(${Array(10).fill("____").join(", ")});<br>}`;
  const cases = [
    { title: `Description\r\n\`\`\`js\r\n${fencedCode}\`\`\``, count: 10, expected: fencedSegments },
    { title: `<pre><code>${htmlCode}</code></pre>`, count: 10, expected: htmlSegments },
    { title: "call([[1]], [[2]]);", count: 2, expected: ["call(", ", ", ");"] },
    { title: "```\n[[1]] [[2]]\n```\n```\n[[1]] [[2]]\n```", count: 2 },
    { title: "call([[1]], ____);", count: 2 },
    { title: "call([[1]], [[1]]);", count: 2 },
    { title: "call([[2]], [[1]]);", count: 2 },
    { title: "call([[1]], [[2]]);", count: 3 },
    { title: "No template in this title", count: 2, user_answer: ["[[1]]", "[[2]]"] },
  ];
  const items = cases.map(({ title, count, user_answer }, i) => ({
    ...program,
    question_id: 900 + i,
    question_num: i + 1,
    question_title: title,
    multi_count: count,
    user_answer: user_answer ?? [],
  }));
  const nonprogram = { ...ordinary, question_title: "call([[1]], [[2]]);" };
  await put("exam.json", {
    ...exam,
    exercise_question_types: [
      { name: "Program", items },
      { name: "Other", items: [nonprogram] },
    ],
  });

  const { questions } = await json(show);
  for (const [i, item] of cases.entries()) {
    assert.equal(questions[i].title, item.title);
    assert.equal(questions[i].program.templateSource, item.expected ? "snapshot" : "missing", item.title);
    assert.deepEqual(questions[i].program.segments, item.expected ?? null, item.title);
  }
  assert.equal(questions.at(-1).title, nonprogram.question_title);
  assert.equal(questions.at(-1).program, undefined);

  const { stdout } = await run(show);
  assert.match(stdout, /Snapshot template:/);
  assert.ok(stdout.includes(fencedCode));
  assert.ok(stdout.includes("call([[1]], [[2]]);"));
  assert.ok(stdout.includes("if (a < b && c) {\n  call(" + numbered.join(", ") + ");\n}"));

  await put("templates.json", { examId: 42, templates: [{ questionId: 900, segments }] });
  const overridden = await json([...show, "--templates", "templates.json"]);
  assert.equal(overridden.questions[0].program.templateSource, "local");
  assert.deepEqual(overridden.questions[0].program.segments, segments);
  assert.equal(overridden.questions[1].program.templateSource, "snapshot");
  assert.deepEqual(overridden.questions[1].program.segments, htmlSegments);
});

test("show decodes type 8 code before titles and preserves Unicode and CRLF segments", async (t) => {
  const { put, json, run } = await fixture(t);
  const encode = (text) => Buffer.from(text, "utf8").toString("base64");
  const code = "函数(\r\n  @▁@, café@▁@\r\n);";
  const expected = ["函数(\r\n  ", ", café", "\r\n);"];
  const items = [
    { ...program, question_id: 910, multi_count: 2, question_title: "title([[1]], [[2]])", code: encode(code) },
    { ...program, question_id: 911, multi_count: 2, question_title: "title([[1]], [[2]])", code: null },
    { ...program, question_id: 912, multi_count: 2, question_title: "title([[1]], [[2]])" },
    { ...ordinary, question_title: "ordinary", code: encode(code) },
  ];
  await put("exam.json", { ...exam, exercise_question_types: [{ name: "Fixture", items }] });
  const { questions } = await json(show);
  assert.equal(questions[0].program.templateSource, "snapshot");
  assert.deepEqual(questions[0].program.segments, expected);
  for (const question of questions.slice(1, 3)) {
    assert.equal(question.program.templateSource, "snapshot");
    assert.deepEqual(question.program.segments, ["title(", ", ", ")"]);
  }
  assert.equal(questions[3].program, undefined);
  assert.ok((await run(show)).stdout.includes("函数(\r\n  [[1]], café[[2]]\r\n);"));
  const override = ["local(", ", ", ")"];
  await put("templates.json", { examId: 42, templates: [{ questionId: 910, segments: override }] });
  const overridden = await json([...show, "--templates", "templates.json"]);
  assert.equal(overridden.questions[0].program.templateSource, "local");
  assert.deepEqual(overridden.questions[0].program.segments, override);
});

test("show rejects malformed encoded code and mismatched or inexact blank markers without falling back to title", async (t) => {
  const { put, json } = await fixture(t);
  const encode = (text) => Buffer.from(text, "utf8").toString("base64");
  const invalid = [
    "%%%", // Invalid alphabet.
    "YQ", // Missing canonical padding.
    "YR==", // Noncanonical padding bits.
    Buffer.from([0xc3, 0x28]).toString("base64"), // Invalid UTF-8.
    encode("one @▁@ only"),
    encode("three @▁@ @▁@ @▁@"),
    encode("wrong @_@ and @ @"),
  ];
  const items = invalid.map((code, i) => ({
    ...program,
    question_id: 920 + i,
    multi_count: 2,
    question_title: "title([[1]], [[2]])",
    code,
  }));
  await put("exam.json", { ...exam, exercise_question_types: [{ name: "Fixture", items }] });
  const { questions } = await json(show);
  for (const [i, question] of questions.entries()) {
    assert.equal(question.program.templateSource, "missing", invalid[i]);
    assert.equal(question.program.segments, null, invalid[i]);
  }
});

test("templates reject wrong exams, duplicate IDs, unknown and ordinary questions and invalid segments", async (t) => {
  const { run, put } = await fixture(t);
  for (const [examId, templates, message] of [
    [43, [template], /Template exam ID/i],
    [42, [template, template], /duplicate/i],
    [42, [{ ...template, questionId: 301 }], /type 8/i],
    [42, [{ ...template, questionId: 999 }], /type 8/i],
    [42, [{ ...template, segments: segments.slice(1) }], /11 segments/i],
    [42, [{ ...template, segments: [null] }], /invalid templates/i],
  ]) {
    await put("templates.json", { examId, templates });
    await run([...show, "--templates", "templates.json"], "", message);
  }
  await put("templates.json", "{");
  await run([...show, "--templates", "templates.json"], "", /Invalid templates JSON/i);
  await put("templates.json", { examId: 42, templates: [template] });
  await put("exam.json", { ...exam, exercise_question_types: [{ name: "Program", items: [program, program] }] });
  await run([...show, "--templates", "templates.json"], "", /Duplicate question ID/i);
});

test("draft preserves strings, checks the new file and refuses overwrites; verify handles shuffled positions", async (t) => {
  const { root, json, run } = await fixture(t);
  const file = path.join(root, "draft.json");
  const local = await json(draft.with(0, "d"), JSON.stringify(answers));
  assert.equal(local.source, "local");
  assert.equal(local.matched, true);
  assert.deepEqual(
    local.blanks,
    answers.map((_, i) => ({ position: i + 1, status: "match" })),
  );
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o077, 0);
  await run(draft, JSON.stringify(answers.with(0, "replace")), /cannot create draft/i);
  await run(draft.with(6, "exam.json"), JSON.stringify(answers), /cannot create draft/i);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), draftFile);
  const result = await json(verify.with(0, "v"));
  assert.deepEqual(result, { ...local, source: "snapshot" });
  assert.equal(await readFile(path.join(root, "exam.json"), "utf8"), JSON.stringify(exam));
});

test("draft validates target before input and never creates a file for invalid data", async (t) => {
  const { root, run, put } = await fixture(t);
  await run(draft.slice(0, -1), "", /Missing required flag: --stdin/i);
  await run(draft.with(1, "43"), null, /Snapshot exam ID/i);
  for (const id of ["301", "999"]) await run(draft.with(2, id), "{", /type 8/i);
  for (const bad of ["{", "{}", JSON.stringify(answers.with(2, 1))]) await run(draft, bad, /array of strings/i);
  for (const count of [9, 11]) await run(draft, JSON.stringify(Array(count).fill("")), /expected 10 answers/i);
  for (const items of [[{ ...program, multi_count: 0 }], [program, program]]) {
    await put("exam.json", { ...exam, exercise_question_types: [{ name: "Program", items }] });
    await run(draft, "{", /blank count|duplicate question/i);
  }
  await assert.rejects(stat(path.join(root, "draft.json")), { code: "ENOENT" });
});

test("verify distinguishes missing from empty strings, preserves order, and reports exact differences", async (t) => {
  const { run, put, json } = await fixture(t);
  await put("draft.json", { ...draftFile, questionId: 802, answers: ["", "Two", "", ...answers.slice(3)] });
  const result = await json(verify.with(2, "802"));
  assert.equal(result.matched, false);
  assert.deepEqual(
    result.blanks.map((x) => x.status),
    ["match", "mismatch", ...Array(8).fill("missing")],
  );
  await run(verify, "", /question ID/i);
  await put("draft.json", { ...draftFile, examId: 99 });
  await run(verify, "", /Draft exam or question ID/i);
  await put("draft.json", { ...draftFile, answers: [] });
  await run(verify, "", /10 draft answers/i);
  await put("draft.json", "{");
  await run(verify, "", /invalid draft/i);
  await put("draft.json", draftFile);
  const sparse = positions
    .filter((x) => x.choice_id !== 4)
    .map((x) => (x.choice_id === 1 ? { ...x, answer_text: answers[0].replaceAll("\r", "") } : x));
  const changed = structuredClone(exam);
  changed.exercise_question_types[0].items[0].user_answer = sparse;
  await put("exam.json", changed);
  const { stdout } = await run(verify);
  assert.match(stdout, /not server confirmation[\s\S]*snapshot[\s\S]*1\s+mismatch[\s\S]*4\s+missing[\s\S]*10\s+match/);
});

test("invalid positions prevent verification without hiding other questions", async (t) => {
  const { run, put, json } = await fixture(t);
  await put("draft.json", draftFile);
  for (const [bad, message] of [
    [[positions[0], positions[0]], /duplicate/i],
    [[{ choice_id: 11, answer_text: "x" }], /out of range/i],
    [[{ choice_id: 0, answer_text: "" }], /out of range/i],
    [[{ choice_id: -1, answer_text: "" }], /out of range/i],
    [["x", positions[0]], /ambiguous/i],
  ]) {
    const changed = structuredClone(exam);
    changed.exercise_question_types[0].items[0].user_answer = bad;
    await put("exam.json", changed);
    await run(verify, "", message);
    const { questions } = await json(show);
    assert.match(questions[0].program.issue, message);
    assert.equal(questions[1].program.blanks[1].answer, "two");
    assert.equal(questions[2].answers[1].text, "keep");
  }
});

test("explicit start and submit warn only on stderr and return parseable JSON on loopback", async (t) => {
  const startedExam = {
    ...exam,
    exercise_question_types: [
      { name: "Program", items: [{ ...program, code: Buffer.from("例\r\n@▁@", "utf8").toString("base64") }, second] },
      { name: "Other", items: [ordinary] },
    ],
  };
  const { run } = await fixture(
    t,
    new Map([
      ["GET /api/exercises/42/start.json", startedExam],
      ["GET /api/exercises/42/exercise_time.json", { has_time: false }],
      [
        "GET /api/exercises/42/begin_commit.json",
        { shixun_undo: 0, question_undo: 0, oj_undo: 0, end_time: "fixture" },
      ],
      ["POST /api/exercises/42/commit_exercise.json", { status: 0, message: "fixture" }],
    ]),
  );
  const flags = ["DEMO", "42", "--login", "fixture", "--json"];
  const start = await run(["start", ...flags]);
  assert.match(start.stderr, /开始或恢复考试.*计时/);
  assert.deepEqual(JSON.parse(start.stdout), startedExam);
  const submit = await run(["submit", ...flags]);
  assert.match(submit.stderr, /提交整卷/);
  assert.deepEqual(JSON.parse(submit.stdout).commit, { status: 0, message: "fixture" });
});
