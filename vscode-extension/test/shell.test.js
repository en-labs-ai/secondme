const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("child_process");
const { shellCommand, systemLine } = require("../lib/shell");

const run = (command) => new Promise((resolve) => {
  cp.execFile(...shellCommand(command), (error, stdout) => resolve({ code: error ? error.code : 0, text: stdout.trim() }));
});

test("commands keep their quotes, pipes and exit code, and Turkish letters survive", { concurrency: true }, async (t) => {
  const node = `"${process.execPath}"`;
  await Promise.all([
    t.test("echo", async () => assert.deepEqual(await run("echo ığüşöçİ"), { code: 0, text: "ığüşöçİ" })),
    t.test("exit code", async () => assert.equal((await run("exit 3")).code, 3)),
    t.test("quotes", async () => assert.equal((await run(`${node} -p "'a|b & c'"`)).text, "a|b & c")),
    t.test("pipe", async () => assert.equal((await run(`echo one| ${node} -p "require('fs').readFileSync(0,'utf8').trim()+'!'"`)).text, "one!")),
    t.test("and", async () => assert.equal((await run("exit 4 && echo no")).code, 4)),
  ]);
});

test("the model is told which shell it writes for", () => {
  assert.match(systemLine("win32", "10.0"), /cmd\.exe/);
  assert.match(systemLine("linux", "6.1"), /Linux.*\/bin\/sh/);
  assert.deepEqual(shellCommand("ls | wc", "linux", {}), ["/bin/sh", ["-c", "ls | wc"], { env: {} }]);
});
