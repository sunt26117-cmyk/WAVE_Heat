import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMultiMosBatchScopeTab,
  buildMultiTempLossBundleFromMosWcca,
  buildMultiTempScopeTabFromMosWcca,
  createDefaultCoupledRcModel,
  createPowerTempModel,
  parseCustomTempGrid,
  runMultiMosBatchSimulation,
  type ThermalJob,
} from '../../../integration';
import { DEFAULT_CONFIG, DEFAULT_DEVICES } from '../../mosSelector/presets';

describe('Multi-MOS Batch Simulation & Same-Color Scope Grouping', () => {
  it('sweeps 4-MOS positions bound to pushed MOS while keeping manual fixed-wattage positions identical across runs', () => {
    const pcb = createDefaultCoupledRcModel('full_bridge_4');
    const mosA = createPowerTempModel({
      name: 'MOS_A_LowRds',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: false,
      points: [
        { tempC: 25, pTotalW: 2.0 },
        { tempC: 125, pTotalW: 3.0 },
      ],
    });
    const mosB = createPowerTempModel({
      name: 'MOS_B_HighRds',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: false,
      points: [
        { tempC: 25, pTotalW: 6.0 },
        { tempC: 125, pTotalW: 9.0 },
      ],
    });

    const baseJob: ThermalJob = {
      jobId: 'job_multi_mos_mixed',
      model: pcb,
      sourceBindings: {
        Q1: { sourceId: 'Q1', mode: 'temp_model', powerModel: mosA, tempLimitC: 150 },
        Q2: { sourceId: 'Q2', mode: 'temp_model', powerModel: mosA, tempLimitC: 150 },
        Q3: { sourceId: 'Q3', mode: 'fixed', powerModel: null, tempLimitC: 150 },
        Q4: { sourceId: 'Q4', mode: 'fixed', powerModel: null, tempLimitC: 150 },
      },
      stages: [
        {
          id: 's1',
          label: '持续加热',
          durationSec: 40,
          fixedPowerW: { Q1: 0, Q2: 0, Q3: 4.0, Q4: 1.25 },
          modelScale: { Q1: 1.0, Q2: 1.5, Q3: 1.0, Q4: 1.0 },
        },
      ],
      options: {
        mode: 'transient',
        tAmbC: 25,
        cycles: 1,
        enableElectroThermalFeedback: true,
      },
    };

    const batch = runMultiMosBatchSimulation(
      baseJob,
      [
        { id: 'cA', label: 'MOS_A', color: '#38bdf8', powerModel: mosA },
        { id: 'cB', label: 'MOS_B', color: '#f59e0b', powerModel: mosB },
      ],
      ['Q1', 'Q2'],
    );

    assert.equal(batch.valid, true, batch.errors.join('; '));
    assert.equal(batch.runs.length, 2);
    assert.deepEqual(batch.sweptSourceIds, ['Q1', 'Q2']);
    assert.deepEqual(batch.fixedSourceIds, ['Q3', 'Q4']);

    const runA = batch.runs[0];
    const runB = batch.runs[1];
    assert.equal(runA.candidateId, 'cA');
    assert.equal(runB.candidateId, 'cB');

    const getSummary = (res: typeof runA.result, sid: string) => {
      const s = res.summaries.find((item) => item.sourceId === sid);
      assert.ok(s, `Missing summary for ${sid}`);
      return s;
    };

    // Manual positions Q3 & Q4 must keep identical power throughout every time step in both runs
    const q3A = runA.result.powerSeriesW.Q3;
    const q3B = runB.result.powerSeriesW.Q3;
    const q4A = runA.result.powerSeriesW.Q4;
    const q4B = runB.result.powerSeriesW.Q4;
    assert.ok(q3A && q3B && q4A && q4B);
    assert.ok(Math.abs(q3A[q3A.length - 1] - 4.0) < 1e-6);
    assert.ok(Math.abs(q3B[q3B.length - 1] - 4.0) < 1e-6);
    assert.ok(Math.abs(q4A[q4A.length - 1] - 1.25) < 1e-6);
    assert.ok(Math.abs(q4B[q4B.length - 1] - 1.25) < 1e-6);

    // Swept positions Q1 & Q2 must heat up significantly more under MOS_B than MOS_A
    const peakQ1A = getSummary(runA.result, 'Q1').tPadPeakC;
    const peakQ1B = getSummary(runB.result, 'Q1').tPadPeakC;
    const peakQ2A = getSummary(runA.result, 'Q2').tPadPeakC;
    const peakQ2B = getSummary(runB.result, 'Q2').tPadPeakC;
    assert.ok(peakQ1B > peakQ1A + 5);
    assert.ok(peakQ2B > peakQ2A + 5);

    // Q2 multiplier (1.5x) produces higher power than Q1 (1.0x) inside the same MOS run
    const pQ1B = runB.result.powerSeriesW.Q1[runB.result.powerSeriesW.Q1.length - 1];
    const pQ2B = runB.result.powerSeriesW.Q2[runB.result.powerSeriesW.Q2.length - 1];
    assert.ok(pQ2B > pQ1B * 1.4);

    // Manual Q3 still feels PCB thermal coupling from hotter Q1/Q2 under MOS_B
    assert.ok(getSummary(runB.result, 'Q3').tPadPeakC > getSummary(runA.result, 'Q3').tPadPeakC);

    // Scope export assigns the exact same color to all temperature & power channels belonging to the same MOS
    const tab = buildMultiMosBatchScopeTab(batch);
    const mosAChannels = tab.drawOrder
      .map((id) => tab.channels[id])
      .filter((ch) => ch.name.includes('MOS_A'));
    const mosBChannels = tab.drawOrder
      .map((id) => tab.channels[id])
      .filter((ch) => ch.name.includes('MOS_B'));

    assert.equal(mosAChannels.filter((ch) => ch.unit === '°C').length, 4);
    assert.equal(mosAChannels.filter((ch) => ch.unit === 'W').length, 4);
    assert.equal(mosBChannels.filter((ch) => ch.unit === '°C').length, 4);
    assert.equal(mosBChannels.filter((ch) => ch.unit === 'W').length, 4);
    for (const ch of mosAChannels) {
      assert.equal(ch.color, '#38bdf8');
    }
    for (const ch of mosBChannels) {
      assert.equal(ch.color, '#f59e0b');
    }
  });

  it('supports arbitrary non-4-MOS position counts (e.g. 6-MOS FOC with 2 swept + 4 fixed positions)', () => {
    const pcb = createDefaultCoupledRcModel('foc_6');
    assert.equal(pcb.sourceIds.length, 6);

    const m1 = createPowerTempModel({
      name: 'M1',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: false,
      points: [
        { tempC: 25, pTotalW: 3.0 },
        { tempC: 125, pTotalW: 4.5 },
      ],
    });
    const m2 = createPowerTempModel({
      name: 'M2',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: false,
      points: [
        { tempC: 25, pTotalW: 6.0 },
        { tempC: 125, pTotalW: 9.0 },
      ],
    });

    const baseJob: ThermalJob = {
      jobId: 'job_6pos',
      model: pcb,
      sourceBindings: Object.fromEntries(
        pcb.sourceIds.map((sid) => [
          sid,
          {
            sourceId: sid,
            mode: sid === 'AH' || sid === 'AL' ? 'temp_model' : 'fixed',
            powerModel: sid === 'AH' || sid === 'AL' ? m1 : null,
            tempLimitC: 150,
          },
        ]),
      ),
      stages: [
        {
          id: 's1',
          label: '稳态加载',
          durationSec: 25,
          fixedPowerW: { AH: 0, AL: 0, BH: 2.5, BL: 2.5, CH: 2.5, CL: 2.5 },
          modelScale: { AH: 1, AL: 1, BH: 1, BL: 1, CH: 1, CL: 1 },
        },
      ],
      options: {
        mode: 'transient',
        tAmbC: 25,
        cycles: 1,
        enableElectroThermalFeedback: true,
      },
    };

    const batch = runMultiMosBatchSimulation(
      baseJob,
      [
        { id: 'm1', label: 'M1', color: '#38bdf8', powerModel: m1 },
        { id: 'm2', label: 'M2', color: '#22c55e', powerModel: m2 },
      ],
      ['AH', 'AL'],
    );
    assert.equal(batch.valid, true, batch.errors.join('; '));
    assert.equal(batch.runs.length, 2);
    assert.deepEqual(batch.sweptSourceIds, ['AH', 'AL']);
    assert.equal(batch.fixedSourceIds.length, 4);
    const ahPeak1 = batch.runs[0].result.summaries.find((s) => s.sourceId === 'AH')!.tPadPeakC;
    const ahPeak2 = batch.runs[1].result.summaries.find((s) => s.sourceId === 'AH')!.tPadPeakC;
    assert.ok(ahPeak2 > ahPeak1 + 5);
  });
});

describe('MOS Selector Multi-Temperature Loss Extraction -> Tab 4 & Optional Scope Waveform', () => {
  it('parses custom temperature grids robustly', () => {
    assert.deepEqual(parseCustomTempGrid('150, 25, 85°C；125c  25  -40'), [-40, 25, 85, 125, 150]);
    assert.deepEqual(parseCustomTempGrid('abc, 999, -100, 50'), [50]);
  });

  it('builds energy-conserving multi-temperature Tab 4 breakdown & PowerTempModel in PWM and 100% bypass modes', () => {
    const dev = DEFAULT_DEVICES[0];
    const grid = [25, 75, 125, 150];

    const pwmBundle = buildMultiTempLossBundleFromMosWcca({
      device: dev,
      cfg: DEFAULT_CONFIG,
      channel: 'typ',
      tempGridC: grid,
      useBypass: false,
    });
    assert.equal(pwmBundle.ok, true, pwmBundle.error);
    assert.ok(pwmBundle.multiTempResult);
    assert.ok(pwmBundle.powerModel);
    assert.equal(pwmBundle.rows.length, grid.length);
    assert.equal(pwmBundle.multiTempResult.steps.length, grid.length);
    assert.equal(pwmBundle.multiTempResult.hasMultiTemp, true);
    assert.equal(pwmBundle.multiTempResult.lowestTempC, 25);

    for (let i = 0; i < pwmBundle.rows.length; i++) {
      const r = pwmBundle.rows[i];
      const sum = r.pCondW + r.pTurnOnW + r.pTurnOffW + r.pFreewheelW + r.pUnclassifiedW;
      assert.ok(Math.abs(sum - r.pTotalW) < 1e-9, `Breakdown must conserve total loss at ${r.tjC}C`);
      assert.ok(r.rdsOnMohm > 0);
      if (i > 0) {
        assert.ok(
          r.rdsOnMohm >= pwmBundle.rows[i - 1].rdsOnMohm,
          'Rds(on) should be non-decreasing with junction temperature',
        );
      }
    }

    const bypassBundle = buildMultiTempLossBundleFromMosWcca({
      device: dev,
      cfg: DEFAULT_CONFIG,
      channel: 'max',
      tempGridC: [25, 125],
      useBypass: true,
    });
    assert.equal(bypassBundle.ok, true, bypassBundle.error);
    assert.equal(bypassBundle.rows.length, 2);
    for (const r of bypassBundle.rows) {
      assert.equal(r.pTurnOnW, 0);
      assert.equal(r.pTurnOffW, 0);
      assert.equal(r.pFreewheelW, 0);
      assert.ok(Math.abs(r.pCondW - r.pTotalW) < 1e-9);
    }
  });

  it('optionally synthesizes a merged multi-temperature stepped Oscilloscope TabState', () => {
    const dev = DEFAULT_DEVICES[0];
    const res = buildMultiTempScopeTabFromMosWcca({
      device: dev,
      cfg: DEFAULT_CONFIG,
      channel: 'typ',
      tempGridC: [25, 125],
      useBypass: false,
      cycles: 1,
    });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.tab);

    const stepLabels = new Set(
      res.tab.drawOrder
        .map((id) => res.tab!.channels[id]?.ltspiceStepLabel)
        .filter((s): s is string => Boolean(s)),
    );
    assert.equal(stepLabels.has('temp=25'), true);
    assert.equal(stepLabels.has('temp=125'), true);

    const visibleAt25 = res.tab.drawOrder
      .map((id) => res.tab!.channels[id])
      .filter((ch) => ch.ltspiceStepLabel === 'temp=25' && ch.visible);
    const visibleAt125 = res.tab.drawOrder
      .map((id) => res.tab!.channels[id])
      .filter((ch) => ch.ltspiceStepLabel === 'temp=125' && ch.visible);
    assert.ok(visibleAt25.length > 0, 'Lowest temperature traces should be visible by default');
    assert.equal(visibleAt125.length, 0, 'Higher temperature traces should start hidden to keep scope readable');
  });
});

describe('ThermalSimSnapshotHub Push Mode Guard (Single-MOS vs Batch Compare)', () => {
  it('keeps sequential single-MOS pushes in single mode and only marks batch mode for explicit multi-MOS pushes', async () => {
    const { thermalSimHub } = await import('../../../integration');
    thermalSimHub.clearForTests();

    const mA = createPowerTempModel({
      name: 'Single_MOS_A',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: false,
      points: [{ tempC: 25, pTotalW: 2 }, { tempC: 125, pTotalW: 3 }],
    });
    const mB = createPowerTempModel({
      name: 'Single_MOS_B',
      sourceKind: 'mos_selector_wcca',
      source: 'test',
      hasBreakdown: false,
      points: [{ tempC: 25, pTotalW: 4 }, { tempC: 125, pTotalW: 6 }],
    });

    // Sequential single-MOS pushes (user assigning different MOS to Q1 and Q2)
    thermalSimHub.pushPowerModel(mA);
    thermalSimHub.pushPowerModel(mB);
    let snap = thermalSimHub.getSnapshot();
    assert.equal(snap.powerModels.length, 2);
    assert.equal(snap.lastPowerPushKind, 'single');
    assert.deepEqual(snap.lastPowerBatchModelIds, []);

    // Explicit multi-MOS batch comparison push
    thermalSimHub.pushPowerModelsBatch([mA, mB]);
    snap = thermalSimHub.getSnapshot();
    assert.equal(snap.lastPowerPushKind, 'batch');
    assert.deepEqual(snap.lastPowerBatchModelIds, [mA.id, mB.id]);

    // Pushing a single MOS afterwards returns to single mode
    thermalSimHub.pushPowerModel(mA);
    snap = thermalSimHub.getSnapshot();
    assert.equal(snap.lastPowerPushKind, 'single');
    assert.deepEqual(snap.lastPowerBatchModelIds, []);

    // Project import with triggerCompare: false never forces batch compare ON
    thermalSimHub.pushPowerModelsBatch([mA, mB], { triggerCompare: false });
    snap = thermalSimHub.getSnapshot();
    assert.equal(snap.lastPowerPushKind, 'single');
    assert.deepEqual(snap.lastPowerBatchModelIds, []);
  });
});
