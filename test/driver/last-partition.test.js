const assert = require("node:assert");
const { describe, it } = require("node:test");

const { Filesystem } = require("../../src/utils/filesystem");

async function lastPartition(children) {
  const filesystem = new Filesystem();
  filesystem.getBlockDevice = async () => ({ children });
  return await filesystem.getBlockDeviceLastPartition("/dev/disk");
}

function part(path, majMin) {
  return { path, "maj:min": majMin, type: "part" };
}

describe("getBlockDeviceLastPartition", () => {
  it("returns the only partition", async () => {
    assert.equal(await lastPartition([part("/dev/sdb1", "8:17")]), "/dev/sdb1");
  });

  it("orders partition 10 after partition 9", async () => {
    const children = [
      part("/dev/sda1", "8:1"),
      part("/dev/sda9", "8:9"),
      part("/dev/sda10", "8:10"),
    ];
    assert.equal(await lastPartition(children), "/dev/sda10");
    assert.equal(await lastPartition(children.reverse()), "/dev/sda10");
  });

  it("handles minors gaining a digit with few partitions", async () => {
    assert.equal(
      await lastPartition([
        part("/dev/sdg3", "8:99"),
        part("/dev/sdg4", "8:100"),
      ]),
      "/dev/sdg4"
    );
  });

  it("ignores minors which are not in partition order", async () => {
    assert.equal(
      await lastPartition([
        part("/dev/sda15", "8:15"),
        part("/dev/sda16", "259:0"),
      ]),
      "/dev/sda16"
    );
    assert.equal(
      await lastPartition([
        part("/dev/nvme0n1p1", "259:7"),
        part("/dev/nvme0n1p2", "259:3"),
      ]),
      "/dev/nvme0n1p2"
    );
  });

  it("supports multipath partitions, including all digit wwids", async () => {
    assert.equal(
      await lastPartition([
        part("/dev/mapper/mpatha-part10", "253:2"),
        part("/dev/mapper/mpatha-part9", "253:5"),
      ]),
      "/dev/mapper/mpatha-part10"
    );
    const wwid = "/dev/mapper/360014051234567890123456789012345";
    assert.equal(
      await lastPartition([
        part(`${wwid}2`, "253:2"),
        part(`${wwid}1`, "253:5"),
        part(`${wwid}10`, "253:3"),
      ]),
      `${wwid}10`
    );
  });

  it("ignores children which are not partitions", async () => {
    assert.equal(
      await lastPartition([
        part("/dev/sdb1", "8:17"),
        { path: "/dev/sdb9", "maj:min": "253:9", type: "lvm" },
      ]),
      "/dev/sdb1"
    );
  });
});
