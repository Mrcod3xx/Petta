import fs from 'node:fs';
import path from 'node:path';
import {
  formatBenchmarkMarkdownReport,
  runClinicalBenchmark,
} from '@/lib/benchmark/clinical-benchmark';

async function main() {
  const shouldWrite = process.argv.includes('--write');
  const report = await runClinicalBenchmark();
  const markdown = formatBenchmarkMarkdownReport(report);

  console.log(markdown);

  if (shouldWrite) {
    const outDir = path.join(process.cwd(), 'reports');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'clinical-benchmark-report.md'), `${markdown}\n`, 'utf8');
    fs.writeFileSync(
      path.join(outDir, 'clinical-benchmark-report.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8'
    );
    console.log('\nSaved reports/clinical-benchmark-report.md and reports/clinical-benchmark-report.json');
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exitCode = 1;
});
