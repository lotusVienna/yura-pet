// 用 esbuild 逐个打包 *.test.ts 并用 node 运行；任一失败则整体失败。
import { build } from "esbuild";
import { readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const roots = ["src/modules/ai", "src/modules", "src/modules/chatHistory"];
const out = join(process.cwd(), ".tmp-tests");
mkdirSync(out, { recursive: true });
let failed = 0;
const seen = new Set();
for (const dir of roots) {
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".test.ts"))) {
    const entry = join(dir, f);
    if (seen.has(entry)) continue;
    seen.add(entry);
    const outfile = join(out, f.replace(".ts", ".mjs"));
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      external: ["sql.js", "sql.js/dist/sql-asm.js"],
      logLevel: "error",
    });
    const r = spawnSync(process.execPath, [outfile], { encoding: "utf8", cwd: process.cwd() });
    const pass = (r.stdout.match(/^PASS/gm) || []).length;
    console.log(`${r.status === 0 ? "OK  " : "FAIL"} ${entry} (PASS lines: ${pass})`);
    if (r.status !== 0) { failed++; console.log(r.stdout, r.stderr); }
  }
}
process.exit(failed ? 1 : 0);
