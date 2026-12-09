// Prints the v2 line id for a fact (DESIGN 7.2). Usage: node scripts/line-id.ts "<fact text>" [YYYY-MM-DD]
import { computeLineId } from "../src/core/format.ts";

const [text, at] = process.argv.slice(2);
if (!text) {
  process.stderr.write('usage: node scripts/line-id.ts "<fact text>" [at-date]\n');
  process.exit(2);
}
process.stdout.write(`${computeLineId(text, at)}\n`);
