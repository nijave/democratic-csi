const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, describe, it } = require("node:test");

const { CsiBaseDriver } = require("../../src/driver/index");
const { Filesystem } = require("../../src/utils/filesystem");

const DISK = "/dev/zvol/tank/vol";
const PART = "/dev/zvol/tank/vol-part1";
const EXT4 = "TYPE=ext4\nUSAGE=filesystem\n";
const PART_ENTRY = "PART_ENTRY_SCHEME=gpt\nPART_ENTRY_NUMBER=1\n";

// outputs and exit codes below match util-linux 2.38.1 / diffutils 3.8
const NOTHING_FOUND = { code: 2 };
const AMBIVALENT = {
  code: 8,
  stderr: "ambivalent result (probably more filesystems on the device)",
};
const CMP_DIFFERS = { code: 1, stdout: "differ: char 1026, line 1" };
const CMP_EIO = { code: 2, stderr: "cmp: Input/output error" };

/**
 * Model of a node: `blkid`, `wipefs` and `cmp` describe the on-disk state while
 * `udevFstype` is what lsblk reports. mkfs/sfdisk are only recorded.
 */
function fakeNode({
  partitioned = false,
  udevFstype = null,
  blkid = NOTHING_FOUND,
  wipefs = {},
  cmp = {},
  missing = [],
} = {}) {
  const calls = [];
  const state = { blkid, partitioned };

  function lsblk(args) {
    const target = args[args.length - 1];
    const part = {
      path: PART,
      type: "part",
      fstype: udevFstype,
      pkname: "zvol/tank/vol",
      "maj:min": "8:1",
      size: 2,
    };
    const disk = { path: DISK, type: "disk", fstype: udevFstype, size: 3 };
    if (state.partitioned) {
      disk.fstype = null;
      disk.children = [part];
    }
    let blockdevices = [target == PART ? part : disk];
    if (!target.startsWith("/dev/")) {
      blockdevices = state.partitioned ? [disk, part] : [disk];
    }
    return { stdout: JSON.stringify({ blockdevices }) };
  }

  function run(command, args) {
    if (command.startsWith("mkfs.")) {
      state.blkid = { stdout: `DEVNAME=x\nTYPE=${command.slice(5)}\n` };
      return {};
    }
    switch (command) {
      case "realpath":
        return { stdout: `${args[0]}\n` };
      case "lsblk":
        return lsblk(args);
      case "blkid":
        return state.blkid;
      case "wipefs":
        return wipefs;
      case "cmp":
        return cmp;
      case "sfdisk":
        state.partitioned = true;
        return {};
      default:
        return {};
    }
  }

  function spawn(command, args) {
    calls.push([command, ...args]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { setEncoding() {}, write() {}, end() {} };
    setImmediate(() => {
      if (missing.includes(command)) {
        const err = new Error(`spawn ${command} ENOENT`);
        err.code = "ENOENT";
        child.emit("error", err);
        child.emit("close", -2);
        return;
      }
      const { code = 0, stdout = "", stderr = "" } = run(command, args);
      child.stdout.emit("data", stdout);
      child.stderr.emit("data", stderr);
      child.emit("close", code);
    });
    return child;
  }

  return {
    filesystem: new Filesystem({ executor: { spawn } }),
    ran: (prefix) => calls.filter(([command]) => command.startsWith(prefix)),
  };
}

describe("format only confirmed blank devices", () => {
  const strategy = process.env.FILESYSTEM_TYPE_DETECTION_STRATEGY;
  const log = console.log;
  let staging;

  beforeEach(() => {
    console.log = () => {};
    staging = fs.mkdtempSync(path.join(os.tmpdir(), "csi-stage-"));
  });

  afterEach(() => {
    console.log = log;
    fs.rmSync(staging, { recursive: true });
    if (strategy === undefined) {
      delete process.env.FILESYSTEM_TYPE_DETECTION_STRATEGY;
    } else {
      process.env.FILESYSTEM_TYPE_DETECTION_STRATEGY = strategy;
    }
  });

  // drives the real NodeStageVolume, zfs-local is the attach driver with the
  // least setup before the shared format logic
  async function stage(node, fs_type = "ext4") {
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    const driver = new CsiBaseDriver(
      { logger, csiVersion: "1.5.0" },
      { service: { node: { capabilities: { rpc: [] } } } }
    );
    const mounts = [];
    driver.getDefaultFilesystemInstance = () => node.filesystem;
    driver.getDefaultMountInstance = () => ({
      deviceIsMountedAtPath: async () => false,
      mount: async (device, target, args) => mounts.push([device, args[1]]),
    });
    driver.getDefaultISCSIInstance = () => ({});
    driver.getDefaultNVMEoFInstance = () => ({});
    driver.getDefaultZetabyteInstance = () => ({
      zfs: {
        get: async () => ({ "tank/vol": { type: { value: "volume" } } }),
      },
    });
    driver.__getNodeOsDriver = () => "posix";
    driver.assertCapabilities = async () => ({ valid: true });

    await driver.NodeStageVolume({
      request: {
        volume_id: "vol",
        staging_target_path: staging,
        volume_capability: { access_type: "mount", mount: { fs_type } },
        volume_context: {
          node_attach_driver: "zfs-local",
          zfs_asset_name: "tank/vol",
        },
        secrets: {},
      },
    });
    return mounts;
  }

  for (const strategy of ["lsblk", "blkid"]) {
    describe(`NodeStageVolume with ${strategy} strategy`, () => {
      beforeEach(() => {
        process.env.FILESYSTEM_TYPE_DETECTION_STRATEGY = strategy;
      });

      it("mounts an existing filesystem when udev data is empty", async () => {
        const node = fakeNode({
          partitioned: true,
          udevFstype: null,
          blkid: { stdout: `DEVNAME=${PART}\n${EXT4}${PART_ENTRY}` },
          cmp: CMP_DIFFERS,
        });
        const mounts = await stage(node);
        assert.strictEqual(node.ran("growpart").length, 1);
        assert.deepStrictEqual(node.ran("mkfs"), []);
        assert.deepStrictEqual(mounts, [[PART, "ext4"]]);
      });

      for (const fs_type of ["ext4", "xfs", "btrfs", "vfat", "exfat"]) {
        it(`formats a blank disk with ${fs_type}`, async () => {
          const node = fakeNode();
          const mounts = await stage(node, fs_type);
          assert.strictEqual(node.ran(`mkfs.${fs_type}`).length, 1);
          assert.deepStrictEqual(mounts, [[DISK, fs_type]]);
        });
      }

      it("partitions and formats a blank disk with ntfs", async () => {
        const node = fakeNode();
        const mounts = await stage(node, "ntfs");
        assert.strictEqual(node.ran("sfdisk").length, 2);
        assert.strictEqual(node.ran("mkfs.ntfs").length, 1);
        assert.deepStrictEqual(mounts, [[PART, "ntfs3"]]);
      });

      it("formats a blank partition", async () => {
        const node = fakeNode({
          partitioned: true,
          blkid: { stdout: `DEVNAME=${PART}\n${PART_ENTRY}` },
        });
        await stage(node);
        assert.deepStrictEqual(node.ran("mkfs"), [
          ["mkfs.ext4", "-m", "0", PART],
        ]);
      });

      const refused = {
        "blkid is ambivalent": { blkid: AMBIVALENT },
        "blkid fails": { blkid: { code: 4 } },
        "blkid is missing": { missing: ["blkid"] },
        // busybox exits 0 without output for a blank device
        "blkid has no output": { blkid: {} },
        "only a partition table is present": {
          blkid: { stdout: `DEVNAME=${DISK}\nPTTYPE=gpt\n` },
        },
        "only wipefs finds a signature": {
          wipefs: { stdout: "DEVICE OFFSET TYPE UUID LABEL\nvol 0x18 gpt" },
        },
        "wipefs fails": { wipefs: { code: 1 } },
        "wipefs is missing": { missing: ["wipefs"] },
        "the device cannot be read": { cmp: CMP_EIO },
        "there is data without a signature": { cmp: CMP_DIFFERS },
        "cmp is missing": { missing: ["cmp"] },
      };
      for (const [name, options] of Object.entries(refused)) {
        for (const fs_type of ["ext4", "ntfs"]) {
          it(`fails without writing when ${name} (${fs_type})`, async () => {
            const node = fakeNode(options);
            await assert.rejects(stage(node, fs_type));
            assert.deepStrictEqual(node.ran("mkfs"), []);
            assert.deepStrictEqual(node.ran("sfdisk"), []);
          });
        }
      }

      it("does not partition over a filesystem", async () => {
        const node = fakeNode({ blkid: { stdout: `DEVNAME=x\n${EXT4}` } });
        await assert.rejects(stage(node, "ntfs"), /already contains data/);
        assert.deepStrictEqual(node.ran("sfdisk"), []);
      });
    });
  }

  it("formatDevice checks the device itself", async () => {
    const node = fakeNode({ blkid: { stdout: `DEVNAME=x\n${EXT4}` } });
    await assert.rejects(
      node.filesystem.formatDevice(DISK, "ext4", ["-F"]),
      /already contains data/
    );
    assert.deepStrictEqual(node.ran("mkfs"), []);
  });

  it("the error names the device and the probe output", async () => {
    const node = fakeNode({ cmp: CMP_EIO });
    await assert.rejects(
      node.filesystem.deviceIsBlank(DISK),
      /cannot confirm device \/dev\/zvol\/tank\/vol is blank.*Input\/output error/
    );
  });
});
