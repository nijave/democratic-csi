const assert = require("node:assert");
const { it } = require("node:test");

const { Filesystem } = require("../../src/utils/filesystem");

it("Filesystem.exec rejects when the command is not installed", async () => {
  await assert.rejects(
    new Filesystem().exec("democratic-csi-no-such-command", []),
    { code: "ENOENT" }
  );
});
