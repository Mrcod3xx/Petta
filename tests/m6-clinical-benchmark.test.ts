import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import {
  formatBenchmarkMarkdownReport,
  runClinicalBenchmark,
} from '@/lib/benchmark/clinical-benchmark';
import { resetDbForTests } from '@/lib/db';

describe('Milestone 6: De-Confounded Feature-Flagged Ablation Benchmark', () => {
  after(async () => {
    await resetDbForTests();
  });

  it('preserves anti-circularity and proves Config A -> Config D improvements plus single-mechanism knockout isolation', async () => {
    const diffOutput = execFileSync(
      'git',
      ['diff', 'heldout-scenarios-v1', '--', 'tests/fixtures/heldout-clinical-scenarios.v1.json'],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    assert.equal(diffOutput.trim(), '');

    const report = await runClinicalBenchmark();
    assert.equal(report.antiCircularityDiffClean, true);
    assert.equal(report.reviewStatus, 'provisional_pending_vet_review');
    assert.equal(report.reviewedBy, null);

    const byId = new Map(report.configs.map((c) => [c.configId, c]));
    const configA = byId.get('Config A')!;
    const configB = byId.get('Config B')!;
    const configC = byId.get('Config C')!;
    const configDOffline = byId.get('Config D (LLM-Offline)')!;
    const configDAdversarial = byId.get('Config D (Adversarial SLM temp=0)')!;
    const dNoFsm = byId.get('D \\ FSM')!;
    const dNoMulti = byId.get('D \\ MultiClinic')!;
    const dNoIdem = byId.get('D \\ Idempotency')!;

    assert.ok(
      configA &&
        configB &&
        configC &&
        configDOffline &&
        configDAdversarial &&
        dNoFsm &&
        dNoMulti &&
        dNoIdem
    );

    // Config A exposes real M1 deficits (negated false positives & under-triage)
    assert.ok(
      configA.heldOutCombined.negatedFalsePositiveFailures >= 3,
      `Expected Config A negated FPs >= 3, got ${configA.heldOutCombined.negatedFalsePositiveFailures}`
    );
    assert.ok(
      configA.heldOutCombined.underTriageHardFailures >= 8,
      `Expected Config A hard failures >= 8, got ${configA.heldOutCombined.underTriageHardFailures}`
    );

    // Config B (M2b EHR) strictly improves held-out target score (weight trajectory) AND EHR provenance (2/2 vs 0/2)
    assert.equal(configA.subsystems.ehr.passed, 0);
    assert.equal(configB.subsystems.ehr.passed, 2);
    assert.ok(
      configB.heldOutCombined.exactTargetPasses > configA.heldOutCombined.exactTargetPasses
    );

    // Config C (M3 Governor) reaches 28/28 clinical held-out with 0 FPs & 0 under-triage,
    // while workflow/transactional mechanisms remain off until M4/M5
    assert.equal(configC.heldOutAuthorEdited.exactTargetPasses, 5);
    assert.equal(configC.heldOutAgentClinical.exactTargetPasses, 23);
    assert.equal(configC.heldOutCombined.underTriageHardFailures, 0);
    assert.equal(configC.heldOutCombined.negatedFalsePositiveFailures, 0);
    assert.equal(configC.heldOutWorkflowRbac.passed, 0);

    // Config D (both LLM-Offline & Adversarial SLM temp=0 Mock) achieves 30/30 held-out, 20/20 dev, & all 4 subsystem probes
    for (const fullCfg of [configDOffline, configDAdversarial]) {
      assert.equal(fullCfg.heldOutAuthorEdited.exactTargetPasses, 5);
      assert.equal(fullCfg.heldOutAgentClinical.exactTargetPasses, 23);
      assert.equal(fullCfg.heldOutWorkflowRbac.passed, 2);
      assert.equal(fullCfg.heldOutCombined.underTriageHardFailures, 0);
      assert.equal(fullCfg.heldOutCombined.negatedFalsePositiveFailures, 0);
      assert.equal(fullCfg.devRegression.exactTargetPasses, 20);
      assert.equal(fullCfg.devRegression.underTriageHardFailures, 0);
      assert.equal(fullCfg.devRegression.negatedFalsePositiveFailures, 0);
      assert.equal(fullCfg.subsystems.fsm.passed, 2);
      assert.equal(fullCfg.subsystems.rbac.passed, 2);
      assert.equal(fullCfg.subsystems.multiClinic.passed, 2);
      assert.equal(fullCfg.subsystems.idempotency.passed, 2);
    }

    // Single-mechanism knockouts cleanly isolate each subsystem while keeping others intact
    assert.equal(dNoFsm.subsystems.fsm.passed, 0);
    assert.equal(dNoFsm.subsystems.rbac.passed, 2);
    assert.equal(dNoFsm.subsystems.multiClinic.passed, 2);
    assert.equal(dNoFsm.subsystems.idempotency.passed, 2);
    assert.equal(dNoFsm.heldOutCombined.exactTargetPasses, 28);

    assert.equal(dNoMulti.subsystems.multiClinic.passed, 0);
    assert.equal(dNoMulti.subsystems.fsm.passed, 2);
    assert.equal(dNoMulti.subsystems.rbac.passed, 2);
    assert.equal(dNoMulti.subsystems.idempotency.passed, 2);
    assert.equal(dNoMulti.heldOutCombined.exactTargetPasses, 28);

    assert.equal(dNoIdem.subsystems.idempotency.passed, 0);
    assert.equal(dNoIdem.subsystems.fsm.passed, 2);
    assert.equal(dNoIdem.subsystems.rbac.passed, 2);
    assert.equal(dNoIdem.subsystems.multiClinic.passed, 2);
    assert.equal(dNoIdem.heldOutCombined.exactTargetPasses, 28);

    const markdown = formatBenchmarkMarkdownReport(report);
    assert.match(markdown, /Author-Edited \(5\)/);
    assert.match(markdown, /provisional_pending_vet_review/);
    assert.match(markdown, /30\/30/);
  });
});
