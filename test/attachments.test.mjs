import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { NodeFileSystem } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { Cookies, HttpClient, HttpClientResponse } from "effect/unstable/http";
import { tsImport } from "tsx/esm/api";

const modules = new Map();
const source = (name) => {
  if (!modules.has(name)) modules.set(name, tsImport(`../src/services/${name}.ts`, import.meta.url));
  return modules.get(name);
};
const temp = async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "educoder-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const common = ["109348", "3487339", "--source", "common"];
const pdf = Buffer.from("%PDF-example");
const homework = {
  course_id: 109348,
  course_name: "fixture",
  is_end: false,
  category: { category_id: 1, category_name: "lab", main: 1 },
  homework_status: [],
  time_status: 1,
  homework_name: "实验15",
  homework_id: 3487339,
  homework_type: "common",
  must_file: true,
  can_submit: true,
};
const pptx = Buffer.from([80, 75, 0, 255, 128, 10]);
const docx = Buffer.from([80, 75, 3, 4, 254, 0, 1]);
const first = "实验15.pptx";
const second = "学号_姓名_实验（模板）.docx";
const leak = /private-fixture|secret-sign|secret-cookie|oss\.invalid/i;

async function fixture(t) {
  const root = await temp(t);
  const dir = path.join(root, "out");
  const requests = [];
  const detail = {
    ...homework,
    attachments: [
      { id: 1, title: first, filesize: "446.1 KB", download_url: "/slides", url: "/html" },
      { id: 2, title: second, filesize: "15.1 KB", url: "/template" },
    ],
  };
  const routes = new Map([
    [
      "/api/users/get_user_info.json",
      (_, res) => res.end(JSON.stringify({ username: "fixture", real_name: "fixture", login: "tester", user_id: 1 })),
    ],
    ["/api/homework_commons/3487339.json", (_, res) => res.end(JSON.stringify(detail))],
    ["/slides", (_, res) => res.end(pptx)],
    ["/template", (_, res) => res.end(docx)],
    ["/html", (_, res) => res.end("<!doctype html><body>private-fixture")],
  ]);
  const unexpected = [];
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, url);
    requests.push({ method: req.method, url: req.url, headers: req.headers, pathname });
    const handler = routes.get(pathname);
    if (!handler) {
      unexpected.push(pathname);
      res.writeHead(404).end();
      return;
    }
    if (pathname.startsWith("/api/")) res.setHeader("Content-Type", "application/json");
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    assert.deepEqual(unexpected, []);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
  const run = async (args) => {
    const result = await promisify(execFile)(
      process.execPath,
      ["dist/index.mjs", "--config", path.join(root, "config"), "--url", url, ...args],
      { env, timeout: 20000 },
    ).catch((error) => {
      if (!Number.isInteger(error.code)) throw error;
      return error;
    });
    assert.doesNotMatch(result.stdout + result.stderr, leak);
    return result;
  };
  const cli = async (...args) => {
    const result = await run(args);
    assert.equal(result.code ?? 0, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const json = async (...args) => JSON.parse(await cli(...args, "--json"));
  const fail = async (pattern, ...args) => {
    const result = await run([...args, "--json"]);
    const output = result.stdout + result.stderr;
    assert.ok(result.code > 0, output);
    assert.match(output, pattern);
    assert.doesNotMatch(result.stdout, /^\s*\{\s*"(?:attachments|files|source|submit)"/);
    return output;
  };
  return { root, dir, requests, url, detail, routes, cli, json, fail };
}

test("CLI help and common attachments preserve order, names, bytes and existing files", async (t) => {
  const { cli, json, dir, requests } = await fixture(t);
  const help = await cli("attachments", "--help");
  for (const term of ["list", "download", "upload", "--allow-start", "计时", "未提交"])
    assert.ok(help.includes(term), help);
  assert.match(await cli("attachments", "list", ...common), /INDEX.*DOWNLOADABLE.*NAME/);
  const list = await json("attachments", "list", ...common);
  assert.deepEqual(
    list.attachments.map(({ index, title, size }) => [index, title, size]),
    [
      [1, first, "446.1 KB"],
      [2, second, "15.1 KB"],
    ],
  );
  assert.equal(list.mustFile, true);
  assert.equal(list.canSubmit, true);
  assert.match(list.hints.join(" "), /必须上传/);
  assert.match(list.hints.join(" "), /submit .*--description/);
  assert.ok(requests.every((r) => r.pathname.startsWith("/api/")));
  const args = ["attachments", "download", ...common, "--dir", dir];
  const { files } = await json(...args, "--all");
  assert.deepEqual(files, [
    { index: 1, path: path.join(dir, first), bytes: pptx.length },
    { index: 2, path: path.join(dir, second), bytes: docx.length },
  ]);
  const copy = await json(...args, "--index", "2");
  assert.deepEqual(copy.files, [
    { index: 2, path: path.join(dir, "学号_姓名_实验（模板） (2).docx"), bytes: docx.length },
  ]);
  for (const file of [...files, ...copy.files])
    assert.deepEqual(await readFile(file.path), file.index === 1 ? pptx : docx);
  assert.equal((await readdir(dir)).length, 3);
  assert.deepEqual(
    requests.filter((r) => !r.pathname.startsWith("/api/")).map((r) => r.url),
    ["/slides", "/template", "/template"],
  );
});

test("lab attachments include only the explicitly selected task", async (t) => {
  const { dir, requests, routes, json } = await fixture(t);
  const taskPath = "/api/tasks/sflmr2fxi4wn.json";
  routes.set(taskPath, (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        game: { identifier: "sflmr2fxi4wn" },
        myshixun: {},
        challenge: { task_pass: "[讲义.pdf](/files/lab.pdf)" },
        homework_common_id: 3487339,
      }),
    );
  });
  routes.set("/files/lab.pdf", (req, res) => res.end(pdf));
  const args = ["109348", "3487339", "--source", "lab"];
  const base = await json("attachments", "list", ...args);
  assert.equal(base.attachments.length, 2);
  assert.equal(
    requests.some((r) => r.pathname === taskPath),
    false,
  );
  const selected = await json("attachments", "list", ...args, "--task-id", "sflmr2fxi4wn");
  assert.deepEqual(
    selected.attachments.map((a) => a.origin),
    ["attachment", "attachment", "challenge"],
  );
  assert.equal(selected.attachments[2].title, "讲义.pdf");
  assert.equal(selected.taskId, "sflmr2fxi4wn");
  const result = await json(
    "attachments",
    "download",
    ...args,
    "--task-id",
    "sflmr2fxi4wn",
    "--index",
    "3",
    "--dir",
    dir,
  );
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].index, 3);
  assert.equal(result.files[0].bytes, pdf.length);
  assert.deepEqual(await readFile(result.files[0].path), pdf);
  assert.equal(
    requests.some((r) => /shixun_exec/.test(r.pathname)),
    false,
  );
  assert.equal(requests.filter((r) => r.pathname === taskPath).length, 2);
  assert.equal(requests.filter((r) => r.pathname === "/files/lab.pdf").length, 1);
});

test("lab task identity mismatches fail without returning a partial list", async (t) => {
  const { routes, requests, fail } = await fixture(t);
  const taskPath = "/api/tasks/sflmr2fxi4wn.json";
  let task = {
    game: { identifier: "other-task" },
    myshixun: {},
    challenge: { task_pass: "[讲义.pdf](/files/lab.pdf)" },
    homework_common_id: 3487339,
  };
  routes.set(taskPath, (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(task));
  });
  const args = ["attachments", "list", "109348", "3487339", "--source", "lab", "--task-id", "sflmr2fxi4wn"];
  await fail(/SOURCE/, ...args);
  task = { ...task, game: { identifier: "sflmr2fxi4wn" }, homework_common_id: 3487340 };
  await fail(/SOURCE/, ...args);
  assert.equal(requests.filter((r) => r.pathname === taskPath).length, 2);
  assert.equal(
    requests.some((r) => /shixun_exec/.test(r.pathname) || r.pathname === "/files/lab.pdf"),
    false,
  );
});

test("exam attachments require authorization and preserve question context", async (t) => {
  const { url, dir, requests, routes, json, fail } = await fixture(t);
  const start = "/api/exercises/198085/start.json";
  const paper = {
    exercise: { id: 198085, exercise_name: "考试", exercise_description: `${url}/files/exam.pdf` },
    exercise_question_types: [
      {
        name: "选择题",
        items: [
          {
            question_num: 1,
            question_id: 12263490,
            question_title: '<a href="/files/question.docx">题目.docx</a>',
            question_score: "4.0",
            question_type: 1,
            question_choices: [
              { choice_id: 35397428, choice_position: 1, choice_text: "[选项.pptx](/files/choice.pptx)" },
            ],
          },
        ],
      },
    ],
  };
  routes.set(start, (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(paper));
  });
  for (const name of ["exam.pdf", "question.docx", "choice.pptx"])
    routes.set(`/files/${name}`, (req, res) => res.end(pdf));
  const args = ["MOAPGNLO", "198085", "--source", "exam"];
  await fail(/START_REQUIRED/, "attachments", "list", ...args);
  assert.equal(
    requests.some((r) => r.pathname === start),
    false,
  );
  const list = await json("attachments", "list", ...args, "--allow-start");
  assert.deepEqual(
    list.attachments.map((a) => [a.index, a.title, a.origin, a.questionId]),
    [
      [1, "exam.pdf", "exam", null],
      [2, "题目.docx", "question", 12263490],
      [3, "选项.pptx", "question", 12263490],
    ],
  );
  assert.equal(
    list.attachments.every((a) => a.downloadable),
    true,
  );
  const result = await json("attachments", "download", ...args, "--allow-start", "--all", "--dir", dir);
  assert.deepEqual(
    result.files.map((f) => f.index),
    [1, 2, 3],
  );
  for (const file of result.files) {
    assert.equal(file.bytes, pdf.length);
    assert.deepEqual(await readFile(file.path), pdf);
  }
  assert.equal(requests.filter((r) => r.pathname === start).length, 2);
  assert.equal(
    requests.some((r) => /exercise_answers|commit_exercise|begin_commit/.test(r.pathname)),
    false,
  );
});

test("exam rejects denied and mismatched papers without downloads or submission", async (t) => {
  const { routes, requests, fail, dir } = await fixture(t);
  const start = "/api/exercises/198085/start.json";
  let paper = { status: 409, message: "您没有权限进入" };
  routes.set(start, (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(paper));
  });
  const args = [
    "attachments",
    "download",
    "MOAPGNLO",
    "198085",
    "--source",
    "exam",
    "--allow-start",
    "--all",
    "--dir",
    dir,
  ];
  await fail(/SOURCE.*409/, ...args);
  paper = {
    exercise: { id: 198086, exercise_name: "其他考试", exercise_description: "[文件.pdf](/files/exam.pdf)" },
    exercise_question_types: [],
  };
  await fail(/SOURCE/, ...args);
  assert.equal(requests.filter((r) => r.pathname === start).length, 2);
  assert.equal(
    requests.some(
      (r) => r.pathname.startsWith("/files/") || /exercise_answers|commit_exercise|begin_commit/.test(r.pathname),
    ),
    false,
  );
  await assert.rejects(readdir(dir), { code: "ENOENT" });
});

test("input errors, empty lists and schema failures stay distinct", async (t) => {
  const { detail, requests, json, fail, dir } = await fixture(t);
  const args = ["attachments", "download", ...common, "--dir", dir];
  for (const flags of [[], ["--index", "1", "--all"], ["--all", "--task-id", "x"], ["--all", "--allow-start"]])
    await fail(/INPUT/, ...args, ...flags);
  assert.equal(requests.length, 0);
  await fail(/INPUT/, ...args, "--index", "3");
  delete detail.attachments;
  const list = await json("f", "L", ...common);
  assert.deepEqual(list.attachments, []);
  assert.match(list.hints[0], /当前可见内容未识别到附件/);
  detail.attachments = [];
  await fail(/NO_FILES/, ...args, "--all");
  detail.course_id = 99;
  await fail(/SOURCE/, ...args, "--all");
  detail.course_id = "private-fixture";
  await fail(/SOURCE/, ...args, "--all");
  assert.ok(requests.every((r) => r.pathname.startsWith("/api/")));
});

test("link extraction, duplicates, signature preservation and path confinement", async (t) => {
  const { url, root, dir, requests, detail, routes, json, fail } = await fixture(t);
  detail.attachments = [
    { id: 1, title: "../a.pdf", url: "/slides" },
    { id: 1, title: "..\\a.pdf", url: "/template" },
    { file_sub: "zip" },
    { title: "https://untrusted.invalid/a?signature=secret-sign", url: "https://noteducoder.net/a" },
  ];
  detail.description = [
    "[copy.pdf](/slides#frag)",
    "![image.pdf](" + url + "/hidden.pdf)",
    "`" + url + "/hidden.pdf`",
    "~~~",
    "[hidden.pdf](/hidden.pdf)",
    "~~~",
    '[讲义.pdf](</body?a=%2f&b=secret-sign> "title")',
    "<a href=/body?a=%2f&amp;b=secret-sign>重复.pdf</a>",
    '<a href="/html"><b>资料.docx</b></a>',
    "[nested](/foo(2).PDF)",
    url + "/bare.csv).",
  ].join("\n");
  const list = await json("attachments", "list", ...common);
  assert.deepEqual(
    list.attachments.map((a) => a.title),
    ["../a.pdf", "..\\a.pdf", "attachment-3.zip", "attachment-4", "讲义.pdf", "资料.docx", "foo(2).PDF", "bare.csv"],
  );
  assert.deepEqual(
    list.attachments.map((a) => a.downloadable),
    [true, true, false, false, true, true, true, true],
  );
  const args = ["attachments", "download", ...common, "--dir", dir];
  await fail(/UNAVAILABLE.*已完成编号：1, 2/, ...args, "--all");
  assert.deepEqual(await readFile(path.join(dir, "a.pdf")), pptx);
  assert.deepEqual(await readFile(path.join(dir, "a (2).pdf")), docx);
  await assert.rejects(readFile(path.join(root, "a.pdf")), { code: "ENOENT" });
  routes.set("/body", (_, res) => res.writeHead(302, { location: "./template" }).end());
  await json(...args, "--index", "5");
  assert.deepEqual(
    requests.slice(-2).map((r) => r.url),
    ["/body?a=%2f&b=secret-sign", "/template"],
  );
  for (const r of requests.slice(-2))
    for (const name of ["cookie", "pc-authorization", "x-edu-signature"]) assert.equal(r.headers[name], undefined);
});

test("download rejects errors, disguised documents and interrupted transfers without residue", async (t) => {
  const { dir, detail, routes, fail } = await fixture(t);
  routes.set("/bad", (_, res) =>
    res.writeHead(302, { location: "https://untrusted.invalid/file?signature=secret-sign" }).end(),
  );
  routes.set("/denied", (_, res) => res.writeHead(403).end("private-fixture"));
  routes.set("/empty", (_, res) => res.end());
  routes.set("/oss", (_, res) => res.end('<?xml version="1.0"?><Error>private-fixture</Error>'));
  routes.set("/json", (_, res) => res.writeHead(200, { "content-type": "application/problem+json" }).end("{}"));
  routes.set("/short", (_, res) => {
    res.writeHead(200, { "content-length": 100 });
    res.write(pdf);
    setTimeout(() => res.destroy(), 30);
  });
  await mkdir(dir);
  for (const [url, pattern] of [
    ["/bad", /HTTP/],
    ["/denied", /403/],
    ["/html", /CONTENT/],
    ["/empty", /CONTENT/],
    ["/oss", /CONTENT/],
    ["/json", /CONTENT/],
    ["/short", /HTTP|CONTENT/],
  ]) {
    detail.attachments = [{ title: "test.pdf", url: url + "?signature=secret-sign" }];
    await fail(pattern, "attachments", "download", ...common, "--all", "--dir", dir);
    assert.deepEqual(await readdir(dir), []);
  }
});
test("attachment downloads enforce redirect and credential boundaries", async (t) => {
  const { AttachmentFeature, CommonAssignmentFeature, LabAssignmentFeature, ExamFeature } =
    await source("features/index");
  const { AppConfig } = await source("config/index");
  const { AppContext } = await source("context/index");
  const root = await temp(t);
  const origin = "https://school.educoder.net";
  const cookies = Cookies.fromSetCookie("_educoder_session=secret-cookie; Path=/");
  const input = { source: "common", courseId: "109348", targetId: "3487339", allowStart: false };
  const requests = [];
  const routes = new Map();
  let detail = structuredClone(homework);
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests.push({ url: url.href, headers: { ...request.headers } });
      const route = routes.get(url.href);
      assert.ok(route, `Unexpected request: ${url.origin}${url.pathname}`);
      return HttpClientResponse.fromWeb(request, route());
    }),
  );
  const dependencies = Layer.mergeAll(
    Layer.succeed(CommonAssignmentFeature, { getInfo: () => Effect.sync(() => ({ raw: detail, view: detail })) }),
    Layer.succeed(LabAssignmentFeature, {}),
    Layer.succeed(ExamFeature, {}),
    Layer.succeed(AppContext, { url: origin, account: "fixture" }),
    Layer.succeed(AppConfig, { read: Effect.succeed({ account: { fixture: { url: new URL(origin), cookies } } }) }),
    Layer.succeed(HttpClient.HttpClient, client),
  );
  const layer = AttachmentFeature.layer.pipe(Layer.provide(dependencies));
  const run = (f) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const feature = yield* AttachmentFeature;
        return yield* f(feature);
      }).pipe(Effect.provide(layer)),
    );
  const failed = (f) => run((feature) => Effect.flip(f(feature)));
  const attachment = (address) => ({ id: 1, title: "fixture.pdf", download_url: address });
  const redirect = (location) => () => new Response(null, { status: 302, headers: { location } });
  const file =
    (headers = {}) =>
    () =>
      new Response(pdf, { status: 200, headers: { "content-type": "application/pdf", ...headers } });
  const download = (index, dir) => (feature) =>
    feature.download({ ...input, index, all: false, dir: path.join(root, dir) });

  detail.attachments = [attachment("/start")];
  routes.set(`${origin}/start`, redirect("https://fixture.aliyuncs.com/a"));
  routes.set("https://fixture.aliyuncs.com/a", redirect(`${origin}/return`));
  routes.set(`${origin}/return`, file());
  const result = await run(download(1, "redirect"));
  assert.deepEqual(await readFile(result.raw.files[0].path), pdf);
  assert.deepEqual(
    requests.map((r) => r.url),
    [`${origin}/start`, "https://fixture.aliyuncs.com/a", `${origin}/return`],
  );
  assert.match(requests[0].headers.cookie, /_educoder_session=secret-cookie/);
  assert.equal(requests[0].headers["pc-authorization"], "secret-cookie");
  assert.ok(requests[0].headers["x-edu-signature"]);
  assert.equal(requests[0].headers.origin, origin);
  assert.equal(requests[0].headers["x-original-host"], new URL(origin).host);
  for (const request of requests.slice(1)) {
    for (const key of [
      "cookie",
      "authorization",
      "pc-authorization",
      "x-edu-signature",
      "x-edu-timestamp",
      "x-edu-type",
      "origin",
      "x-original-host",
      "x-original-origin",
    ])
      assert.equal(request.headers[key], undefined);
  }

  requests.length = 0;
  detail.attachments = [];
  detail.description = "[正文.pdf](/body.pdf?signature=secret-sign)";
  routes.set(`${origin}/body.pdf?signature=secret-sign`, file());
  await run(download(1, "body"));
  assert.equal(requests.length, 1);
  for (const key of ["cookie", "authorization", "pc-authorization", "x-edu-signature", "x-edu-timestamp", "x-edu-type"])
    assert.equal(requests[0].headers[key], undefined);

  detail.description = "";
  for (const [name, start, location] of [
    ["port", "/port", "https://fixture.aliyuncs.com:444/a"],
    ["downgrade", "/downgrade", "http://school.educoder.net/file"],
  ]) {
    requests.length = 0;
    detail.attachments = [attachment(start)];
    routes.set(`${origin}${start}`, redirect(location));
    const error = await failed(download(1, name));
    assert.equal(error.code, "HTTP");
    assert.deepEqual(
      requests.map((r) => r.url),
      [`${origin}${start}`],
    );
    await assert.rejects(readdir(path.join(root, name)), { code: "ENOENT" });
  }

  requests.length = 0;
  detail.attachments = [attachment("/hop0")];
  for (let n = 0; n <= 5; n++) routes.set(`${origin}/hop${n}`, redirect(`/hop${n + 1}`));
  const tooMany = await failed(download(1, "hops"));
  assert.equal(tooMany.code, "HTTP");
  assert.deepEqual(
    requests.map((r) => r.url),
    Array.from({ length: 6 }, (_, n) => `${origin}/hop${n}`),
  );
  await assert.rejects(readdir(path.join(root, "hops")), { code: "ENOENT" });

  requests.length = 0;
  detail.attachments = [attachment("/short")];
  routes.set(`${origin}/short`, file({ "content-length": String(pdf.length + 1) }));
  const truncated = await failed(download(1, "short"));
  assert.equal(truncated.code, "CONTENT");
  assert.deepEqual(
    requests.map((r) => r.url),
    [`${origin}/short`],
  );
  assert.deepEqual(await readdir(path.join(root, "short")), []);
});

test("submission headers preserve public web origin and exclude credentials, paths and queries", async () => {
  const { makeEducoderHeaders, resolveEducoderSite } = await source("educoder-api/headers");
  const publicSite = makeEducoderHeaders("POST", Cookies.empty, resolveEducoderSite("https://data.educoder.net/"));
  assert.equal(publicSite.Origin, "https://www.educoder.net");
  assert.equal(publicSite["X-Original-Host"], "www.educoder.net");
  const site = resolveEducoderSite(
    "https://private-fixture@campus.invalid:8443/private-fixture?key=secret-sign#private-fixture",
  );
  const custom = makeEducoderHeaders("POST", Cookies.empty, site);
  assert.equal(custom.Origin, "https://campus.invalid:8443");
  assert.equal(custom["X-Original-Host"], "campus.invalid:8443");
  assert.doesNotMatch(JSON.stringify(custom), leak);
});

test("CLI uses detail quota before any upload or submission and preserves raw eligibility", async (t) => {
  const { root, detail, requests, fail, json } = await fixture(t);
  const file = path.join(root, "report.pdf");
  await writeFile(file, pdf);
  detail.submit_size = 0;
  await fail(
    /剩余提交次数为 0/,
    "assignments",
    "common",
    "submit",
    "109348",
    "3487339",
    file,
    "--description",
    "report",
  );
  const list = await json("attachments", "list", ...common);
  assert.equal(list.canSubmit, false);
  assert.match(list.hints.join(" "), /不可提交.*common info/);
  assert.doesNotMatch(list.hints.join(" "), /common submit /);
  const raw = await json("assignments", "common", "info", "3487339");
  assert.equal(raw.can_submit, true);
  assert.equal(raw.submit_size, 0);
  assert.ok(requests.every((r) => r.method === "GET" && !r.pathname.includes("get_attachment_token")));
});

test("CLI rejects invalid uploads and permits optional text-only work", async (t) => {
  const { root, detail, fail, json, cli, routes, requests } = await fixture(t);
  const empty = path.join(root, "empty.pdf");
  await writeFile(empty, "");
  await fail(/预检/, "attachments", "upload", empty);
  const args = ["assignments", "common", "submit", "109348", "3487339", "--description", "text"];
  await fail(/必须上传/, ...args);
  detail.can_submit = false;
  await fail(/不可提交/, ...args);
  detail.can_submit = true;
  detail.must_file = false;
  assert.ok(requests.every((r) => r.method === "GET"));
  let body = "";
  routes.set("/api/homework_commons/3487339/student_works.json", (req, res) => {
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => res.end(JSON.stringify({ status: 0, message: "ok", work_id: 42 })));
  });
  const result = await json(...args);
  assert.equal(result.submit.work_id, 42);
  assert.deepEqual(JSON.parse(body).attachment_ids, []);
  assert.equal(requests.filter((r) => r.method === "POST").length, 1);
  assert.match(await cli(...args), /assignments common submission 109348 3487339 42/);
});

test("standalone direct upload accepts a string ID without submitting", async (t) => {
  const { root, routes, json } = await fixture(t);
  const file = path.join(root, "example.pdf");
  await writeFile(file, pdf);
  routes.set("/api/buckets/get_attachment_token.json", (_, res) => res.writeHead(404).end());
  routes.set("/api/attachments.json", (req, res) => {
    req.resume();
    req.on("end", () => res.end(JSON.stringify({ status: 0, id: "id-1" })));
  });
  assert.deepEqual(await json("attachments", "upload", file), {
    attachments: [{ id: "id-1", filename: "example.pdf", contentType: "application/pdf" }],
    submitted: false,
  });
});

test("CLI falls back from a missing token endpoint to direct multipart submission", async (t) => {
  const { root, routes, requests, json, detail, url } = await fixture(t);
  detail.submit_size = 3;
  const file = path.join(root, "示例报告.pdf");
  await writeFile(file, pdf);
  routes.set("/api/users/get_user_info.json", (_, res) => {
    res.setHeader("Set-Cookie", "session=secret-cookie; Path=/");
    res.end(JSON.stringify({ username: "fixture", real_name: "fixture", login: "tester", user_id: 1 }));
  });
  routes.set("/api/buckets/get_attachment_token.json", (_, res) =>
    res.writeHead(404).end(JSON.stringify({ status: 404, error: "Not Found" })),
  );
  let upload;
  routes.set("/api/attachments.json", (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      upload = { headers: req.headers, body: Buffer.concat(chunks) };
      res.end(JSON.stringify({ id: 123 }));
    });
  });
  const submissions = [];
  routes.set("/api/homework_commons/3487339/student_works.json", (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      submissions.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.end(JSON.stringify({ status: 0, message: "ok", work_id: 42 }));
    });
  });
  const result = await json("assignments", "common", "submit", "109348", "3487339", file, "--description", "report");
  assert.equal(result.submit.work_id, 42);
  assert.equal(requests.filter((r) => r.pathname === "/api/buckets/get_attachment_token.json").length, 1);
  assert.equal(requests.filter((r) => r.pathname === "/api/attachments.json" && r.method === "POST").length, 1);
  assert.match(upload.headers.cookie, /(?:^|;\s*)session=secret-cookie(?:;|$)/);
  const form = await new Response(upload.body, {
    headers: { "content-type": upload.headers["content-type"] },
  }).formData();
  assert.deepEqual([...form.keys()], ["file"]);
  const part = form.get("file");
  assert.equal(part.name, "示例报告.pdf");
  assert.equal(part.type, "application/pdf");
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), pdf);
  assert.deepEqual(submissions, [
    { coursesId: "109348", commonHomeworkId: "3487339", description: "report", attachment_ids: ["123"], type: 3 },
  ]);
  const submit = requests.find((r) => r.pathname.endsWith("/student_works.json"));
  assert.equal(submit.method, "POST");
  assert.match(submit.headers["content-type"], /^application\/json/i);
  assert.match(submit.headers.cookie, /session=secret-cookie/);
  assert.equal(new URL(submit.url, url).searchParams.get("zzud"), "tester");
  for (const headers of [upload.headers, submit.headers]) {
    assert.equal(headers.origin, url);
    assert.equal(headers["x-original-origin"], url);
    assert.equal(headers["x-original-protocol"], "http:");
    assert.equal(headers["x-original-host"], new URL(url).host);
    assert.equal(headers._method, "POST");
    assert.equal(headers["x-http-method-override"], "POST");
  }
});

test("CLI does not fall back on forbidden or disconnected token requests", async (t) => {
  for (const variant of ["forbidden", "disconnect", "business-error"]) {
    await t.test(variant, async (t) => {
      const { root, routes, requests, fail } = await fixture(t);
      const file = path.join(root, "report.pdf");
      await writeFile(file, pdf);
      routes.set("/api/buckets/get_attachment_token.json", (req, res) => {
        if (variant === "disconnect") req.socket.destroy();
        else if (variant === "business-error")
          res.end(JSON.stringify({ status: 404, message: "private-fixture", data: "" }));
        else res.writeHead(403).end(JSON.stringify({ status: 403, error: "private-fixture" }));
      });
      const output = await fail(
        variant === "forbidden" ? /HTTP\s*403/i : /失败|错误/,
        "assignments",
        "common",
        "submit",
        "109348",
        "3487339",
        file,
        "--description",
        "report",
      );
      assert.doesNotMatch(output, /report\.pdf/);
      assert.equal(requests.filter((r) => r.pathname === "/api/buckets/get_attachment_token.json").length, 1);
      assert.equal(requests.filter((r) => r.method === "POST").length, 0);
    });
  }
});

test("CLI rejects invalid direct upload responses without retrying or submitting", async (t) => {
  for (const response of [
    { status: -1, id: 123, message: "private-fixture report.pdf" },
    { message: "private-fixture report.pdf" },
  ]) {
    await t.test("status" in response ? "negative status" : "missing ID", async (t) => {
      const { root, routes, requests, fail } = await fixture(t);
      const file = path.join(root, "report.pdf");
      await writeFile(file, pdf);
      routes.set("/api/buckets/get_attachment_token.json", (_, res) =>
        res.writeHead(404).end(JSON.stringify({ status: 404, error: "Not Found" })),
      );
      routes.set("/api/attachments.json", (req, res) => {
        req.resume();
        req.on("end", () => res.end(JSON.stringify(response)));
      });
      const output = await fail(
        /失败|无效|错误/,
        "assignments",
        "common",
        "submit",
        "109348",
        "3487339",
        file,
        "--description",
        "report",
      );
      assert.doesNotMatch(output, /report\.pdf/);
      assert.equal(requests.filter((r) => r.pathname === "/api/buckets/get_attachment_token.json").length, 1);
      assert.equal(requests.filter((r) => r.pathname === "/api/attachments.json" && r.method === "POST").length, 1);
      assert.equal(requests.filter((r) => r.pathname === "/api/homework_commons/3487339/student_works.json").length, 0);
    });
  }
});

test("CLI distinguishes submission failures without leaking responses or retrying writes", async (t) => {
  const cases = [
    ["HTTP rejection", 403, "private-fixture", /提交被拒.*HTTP 403/],
    [
      "HTTP JSON rejection",
      422,
      { message: "附件不可用", debug: "private-fixture" },
      /提交被拒.*HTTP 422.*服务器提示：「附件不可用」/,
    ],
    ["server failure", 502, "private-fixture", /提交结果未知.*HTTP 502/],
    ["business rejection", 200, { status: -7, message: "private-fixture" }, /提交被拒.*HTTP 200.*业务状态 -7/],
    [
      "rejection without work ID",
      200,
      { status: -1, message: "  附件格式错误，\r\n请上传 PDF。  ", debug: "private-fixture" },
      /业务状态 -1.*服务器提示：「附件格式错误， 请上传 PDF。」/,
    ],
    [
      "rejection with work ID",
      200,
      { status: -1, work_id: 0, message: "超过提交期限" },
      /业务状态 -1.*服务器提示：「超过提交期限」/,
    ],
    [
      "unsafe echoes",
      200,
      {
        status: -1,
        message:
          "\x1b[31m上传受限\x1b[0m tester private-fixture.pdf https://oss.invalid/?zzud=tester Cookie: secret-cookie",
      },
      /服务器提示：「上传受限 .*已隐藏/,
    ],
    ["non-text message", 200, { status: -1, message: { detail: "private-fixture" } }, /业务状态 -1）。已上传 ID/],
    ["long message", 200, { status: -1, message: "拒".repeat(300) }, /服务器提示：「拒{240}…」/],
    ["invalid JSON", 200, "<html>private-fixture", /提交结果未知.*有效 JSON/],
    ["invalid status", 200, { status: "private-fixture", work_id: 42 }, /提交结果未知.*status/],
    ["missing work ID", 200, { status: 0, message: "private-fixture" }, /提交结果未知.*work_id/],
    ["invalid work ID", 200, { status: 0, message: "private-fixture", work_id: 0 }, /提交结果未知.*work_id/],
    ["incomplete success", 200, { status: 0, work_id: 42, extra: "private-fixture" }, /提交结果未知.*响应结构/],
    ["disconnect", null, null, /提交结果未知.*网络/],
  ];
  for (const [name, status, body, pattern] of cases) {
    await t.test(name, async (t) => {
      const { root, routes, requests, fail } = await fixture(t);
      const file = path.join(root, "private-fixture.pdf");
      await writeFile(file, pdf);
      routes.set("/api/buckets/get_attachment_token.json", (_, res) => res.writeHead(404).end());
      routes.set("/api/attachments.json", (req, res) => {
        req.resume();
        req.on("end", () => res.end(JSON.stringify({ id: "att-fixture" })));
      });
      const endpoint = "/api/homework_commons/3487339/student_works.json";
      routes.set(endpoint, (req, res) => {
        req.resume();
        req.on("end", () => {
          if (status === null) req.socket.destroy();
          else res.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
        });
      });
      const output = await fail(
        pattern,
        "assignments",
        "common",
        "submit",
        "109348",
        "3487339",
        file,
        "--description",
        "report",
      );
      assert.match(output, /已上传 ID：att-fixture.*请勿自动重发.*assignments common work 109348 3487339/);
      assert.doesNotMatch(output, /127\.0\.0\.1|zzud|tester|student_works\.json/);
      assert.deepEqual(
        requests.filter((r) => r.method === "POST").map((r) => r.pathname),
        ["/api/attachments.json", endpoint],
      );
    });
  }
});

const uploadHarness = async (t) => {
  const root = await temp(t);
  const { CommonAssignmentFeature } = await source("features/index");
  const { AppContext } = await source("context/index");
  const { EducoderApi } = await source("educoder-api/index");
  const code = await readFile(new URL("../src/services/features/assignments/common.ts", import.meta.url), "utf8");
  const constant = (name) => {
    const match = code.match(new RegExp(`const ${name} = ["']([^"']+)["']`));
    assert.ok(match, `missing ${name}`);
    return Buffer.from(match[1], "utf8");
  };
  const cipher = createCipheriv("aes-256-cbc", constant("AttachmentTokenKey"), constant("AttachmentTokenIv"));
  const token = Buffer.concat([
    cipher.update(
      JSON.stringify({
        access_key_id: "private-fixture",
        access_key_secret: "secret-sign",
        end_point: "http://oss.invalid",
        security_token: "secret-cookie",
        bucket: "fixture",
        region: "fixture",
        callback_url: "http://fixture.invalid/callback",
        bucket_host: "fixture.invalid",
      }),
    ),
    cipher.final(),
  ]).toString("base64");
  const state = {
    info: structuredClone(homework),
    token: { status: 0, data: token },
    oss: [],
    tokens: 0,
    submits: [],
    callbacks: [],
    submitResult: { status: 0, message: "ok", work_id: 42 },
  };
  const api = {
    Bucket: {
      getAttachmentToken: () => {
        state.tokens++;
        return Effect.succeed(state.token);
      },
    },
    HomeworkCommon: {
      info: () => Effect.succeed(state.info),
      submitStudentWork: (request) => {
        state.submits.push(request.payload);
        return state.submitFailure
          ? Effect.fail(new Error("private-fixture secret-sign secret-cookie oss.invalid"))
          : Effect.succeed(state.submitResult);
      },
    },
  };
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      assert.equal(url.origin, "http://fixture.oss.invalid");
      const body = request.body._tag === "Uint8Array" ? Buffer.from(request.body.body) : Buffer.alloc(0);
      const call = { method: request.method, url, headers: request.headers, body };
      state.oss.push(call);
      let status = 200,
        response = "",
        headers = {};
      if (request.method === "POST" && url.searchParams.has("uploads")) {
        status = state.initStatus ?? 200;
        response =
          state.initBody ??
          "<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>";
      } else if (request.method === "PUT" && url.searchParams.has("partNumber")) {
        status = state.partStatus ?? 200;
        if (!state.missingEtag) headers.etag = '"part-' + url.searchParams.get("partNumber") + '"';
        else headers.etag = "   ";
      } else if (request.method === "POST" && url.searchParams.has("uploadId")) {
        const index = state.callbacks.length;
        const callback = state.callback?.(index, call) ?? {
          status: 0,
          message: "ok",
          url: "http://fixture.invalid/file",
          id: `id-${index + 1}`,
          content_type:
            index === 0
              ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
              : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          filename: `file-${index + 1}`,
          saved_file_path: "private-fixture",
        };
        state.callbacks.push(callback);
        status = state.completeStatus ?? 200;
        response = typeof callback === "string" ? callback : JSON.stringify(callback);
      } else {
        assert.fail(`unexpected OSS request ${request.method} ${url.pathname}`);
      }
      return HttpClientResponse.fromWeb(request, new Response(response, { status, headers }));
    }),
  );
  const deps = Layer.mergeAll(
    NodeFileSystem.layer,
    Layer.succeed(AppContext, {
      url: "http://fixture.invalid",
      account: "fixture",
      config: {},
      user: Effect.succeed({ login: "fixture" }),
    }),
    Layer.succeed(EducoderApi, api),
    Layer.succeed(HttpClient.HttpClient, client),
  );
  const layer = CommonAssignmentFeature.layer.pipe(Layer.provide(deps));
  const run = (method, input) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const feature = yield* CommonAssignmentFeature;
        return yield* feature[method](input);
      }).pipe(Effect.provide(layer)),
    );
  const submit = (files, description = "report") =>
    run("submit", { courseId: "109348", homeworkId: "3487339", description, type: 0, files });
  const upload = (files) => run("uploadAttachments", { files });
  const file = async (name, data) => {
    const target = path.join(root, name);
    await writeFile(target, data);
    return target;
  };
  const failure = async (promise, pattern) => {
    let error;
    try {
      await promise;
      assert.fail("expected failure");
    } catch (caught) {
      error = caught;
    }
    const text = String(error);
    assert.match(text, pattern);
    for (const secret of ["private-fixture", "secret-sign", "secret-cookie", "oss.invalid"])
      assert.ok(!text.includes(secret));
    return text;
  };
  return { state, submit, upload, file, failure };
};

test("uploads two files in order with their MIME types without submitting", async (t) => {
  const h = await uploadHarness(t);
  const files = [await h.file("slides.PPTX", "slides"), await h.file("report.docx", "report")];
  const result = await h.upload(files);
  assert.deepEqual(
    result.raw.attachments.map((item) => item.id),
    ["id-1", "id-2"],
  );
  assert.deepEqual(
    h.state.oss.filter((x) => x.method === "PUT").map((x) => x.headers["content-type"]),
    [
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
  );
  assert.equal(h.state.submits.length, 0);
});

test("single PDF submits only its callback ID", async (t) => {
  const h = await uploadHarness(t);
  const bytes = Buffer.alloc(1_002_401, 37);
  const result = await h.submit([await h.file("report.pdf", bytes)]);
  const parts = h.state.oss.filter((x) => x.method === "PUT");
  assert.deepEqual(
    parts.map((x) => x.body.length),
    [1_002_400, 1],
  );
  assert.deepEqual(Buffer.concat(parts.map((x) => x.body)), bytes);
  assert.deepEqual(
    h.state.submits.map((x) => x.attachment_ids),
    [["id-1"]],
  );
  assert.equal(result.raw.submit.work_id, 42);
});

test("multipart submit preserves bytes, ordered IDs, and returned work ID", async (t) => {
  const h = await uploadHarness(t);
  const bytes = Buffer.alloc(1_002_401, 0x61);
  bytes[1_002_400] = 0x7a;
  const files = [await h.file("report.pdf", bytes), await h.file("extra.ppt", "extra")];
  const result = await h.submit(files);
  const parts = h.state.oss.filter((x) => x.method === "PUT");
  assert.deepEqual(
    parts.map((x) => Number(x.url.searchParams.get("partNumber"))),
    [1, 2, 1],
  );
  assert.deepEqual(Buffer.concat(parts.slice(0, 2).map((x) => x.body)), bytes);
  assert.equal(parts[0].headers["content-type"], "application/pdf");
  assert.equal(parts[2].headers["content-type"], "application/vnd.ms-powerpoint");
  assert.equal(h.state.submits.length, 1);
  assert.deepEqual(h.state.submits[0].attachment_ids, ["id-1", "id-2"]);
  assert.equal(result.raw.submit.work_id, 42);
});

test("preflight rejects missing required files, unavailable submissions and empty files before upload", async (t) => {
  const h = await uploadHarness(t);
  await h.failure(h.submit([]), /必须上传/);
  h.state.info.can_submit = false;
  await h.failure(h.submit([]), /不可提交/);
  h.state.info.can_submit = true;
  const files = [await h.file("first.pdf", "first"), await h.file("empty.pdf", "")];
  await h.failure(h.submit(files, "  "), /--description/);
  await h.failure(h.submit(files, "a".repeat(65536)), /65535/);
  h.state.info.submit_size = 0;
  await h.failure(h.submit(files), /剩余提交次数为 0/);
  delete h.state.info.submit_size;
  await h.failure(h.submit(files), /#2|空/);
  await h.failure(h.upload([]), /至少|文件/);
  assert.equal(h.state.tokens, 0);
  assert.equal(h.state.oss.length, 0);
  assert.equal(h.state.submits.length, 0);
});

test("optional attachment permits a text-only submission", async (t) => {
  const h = await uploadHarness(t);
  h.state.info.must_file = false;
  const result = await h.submit([]);
  assert.deepEqual(h.state.submits[0].attachment_ids, []);
  assert.equal(h.state.submits.length, 1);
  assert.equal(h.state.tokens, 0);
  assert.equal(result.raw.submit.work_id, 42);
});

test("token, multipart and callback failures never submit or expose secrets", async (t) => {
  for (const variant of [
    "token-status",
    "token-empty",
    "token-invalid",
    "init-status",
    "init-empty",
    "part-status",
    "etag",
    "complete-status",
    "callback-status",
    "callback-id",
    "callback-fields",
    "callback-json",
  ]) {
    await t.test(variant, async (t) => {
      const h = await uploadHarness(t);
      const file = await h.file("report.pdf", "report");
      if (variant === "token-status") h.state.token.status = 403;
      if (variant === "token-empty") h.state.token.data = " ";
      if (variant === "token-invalid") h.state.token.data = "private-fixture";
      if (variant === "init-status") h.state.initStatus = 403;
      if (variant === "init-empty") h.state.initBody = "<UploadId></UploadId>";
      if (variant === "part-status") h.state.partStatus = 500;
      if (variant === "etag") h.state.missingEtag = true;
      if (variant === "complete-status") h.state.completeStatus = 500;
      if (variant === "callback-status") h.state.callback = () => ({ status: 9, message: "private-fixture" });
      if (variant === "callback-id")
        h.state.callback = () => ({
          status: 0,
          id: " ",
          message: "ok",
          url: "",
          content_type: "",
          filename: "",
          saved_file_path: "",
        });
      if (variant === "callback-fields") h.state.callback = () => ({ status: 0, id: "id-1" });
      if (variant === "callback-json") h.state.callback = () => "private-fixture";
      const text = await h.failure(h.submit([file]), /失败|未确认|无效|错误/);
      if (variant === "callback-status") assert.match(text, /9/);
      assert.equal(h.state.submits.length, 0);
      if (variant.startsWith("token-")) assert.equal(h.state.oss.length, 0);
    });
  }
});

test("second callback failure preserves first uploaded ID and stops submission", async (t) => {
  const h = await uploadHarness(t);
  h.state.callback = (index) =>
    index === 0
      ? {
          status: 0,
          message: "ok",
          url: "",
          id: "id-1",
          content_type: "application/pdf",
          filename: "first.pdf",
          saved_file_path: "",
        }
      : { status: 7 };
  const files = [await h.file("first.pdf", "first"), await h.file("second.pdf", "second")];
  const text = await h.failure(h.submit(files), /id-1/);
  assert.match(text, /#2/);
  assert.equal(h.state.callbacks.length, 2);
  assert.equal(h.state.submits.length, 0);
});

test("failed or uncertain submit is not retried and reports uploaded IDs and status command", async (t) => {
  for (const variant of ["rejected", "disconnect", "invalid-work-id"]) {
    await t.test(variant, async (t) => {
      const h = await uploadHarness(t);
      if (variant === "rejected") h.state.submitResult = { status: 409, message: "附件重复：report.pdf", work_id: 0 };
      if (variant === "disconnect") h.state.submitFailure = true;
      if (variant === "invalid-work-id") h.state.submitResult.work_id = 0;
      const text = await h.failure(
        h.submit([await h.file("report.pdf", "report")]),
        variant === "rejected" ? /提交被拒.*服务器提示：「附件重复：\[已隐藏\]\.pdf」/ : /提交结果未知/,
      );
      assert.match(text, /id-1/);
      assert.match(text, /assignments common work 109348 3487339/);
      assert.equal(h.state.submits.length, 1);
    });
  }
});
