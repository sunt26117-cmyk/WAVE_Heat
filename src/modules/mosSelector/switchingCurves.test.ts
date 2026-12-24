import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, DEFAULT_DEVICES, makeManualParam } from './presets';
import { parseImportedMosJson } from './jsonImport';
import { evaluateDevice } from './wccaEngine';
import { moments, type SwitchingCurves } from './physics/switchingCurves';

const config = { ...DEFAULT_CONFIG, topology: 'SINGLE_SWITCH' as const, vbus: makeManualParam(10,10,10) };
const device = structuredClone(DEFAULT_DEVICES[0]);
const curves: SwitchingCurves = {
  crss_pF: [[0,300],[20,100]],
  coss_pF: [[0,300],[20,100]],
  ciss_pF: [[0,5000],[20,5000]],
  transfer: [
    {tj_C:25, points:[[0,1.7],[20,2.3],[40,2.6],[60,2.8]]},
    {tj_C:125, points:[[0,1.5],[20,2.1],[40,2.4],[60,2.6]]},
  ],
  pre_miller_nC: [[1.5,9],[1.7,10.5],[2.6,16],[2.8,18]],
};
device.dynamic_params.switching_curves = curves;

function close(actual:number, expected:number) {
  assert.ok(Math.abs(actual-expected)<1e-8, `${actual} vs ${expected}`);
}

test('piecewise C(V) moments and calibration through JSON and WCCA', () => {
  const data = parseImportedMosJson(JSON.stringify(device));
  assert.equal(data.error,null);
  assert.deepEqual(data.devices[0].dynamic_params.switching_curves,curves);
  const result = evaluateDevice(data.devices[0],config).typ!;
  close(result.chargeNc.miller,14*2.5/4);
  close(result.chargeNc.current,5.5);
  close(result.gd.vplEff,2.6);
  close(result.parts.pOss,(15-10/3)*52/4*20000e-9);
  const t = result.chargeNc.miller*(1/0.15+1/0.25);
  close(result.parts.pSwVoltage,(15-10/3)/2.5*40*t*20000e-9);
  assert.ok(result.gd.riseWeight < 0.5);
  assert.ok(result.steps.some(s=>s.note?.includes('Crss 积分')));
  const hot = evaluateDevice(device,{...config,tj:makeManualParam(25,75,125)}).typ!;
  close(hot.gd.vplEff,2.5);
  close(moments([[0,100],[20,100]],10)!.resistiveWeight,1/6);
});

test('bridge complementary energy, multi-phase integration and invalid curve rejection', () => {
  const bridge = evaluateDevice(device,{...config,topology:'HALF_BRIDGE_SYNC'}).typ!;
  close(bridge.parts.pOss,10*2.5*52/4*20000e-9);
  const phase = evaluateDevice(device,DEFAULT_CONFIG).typ!;
  assert.ok(phase.parts.pSw>0);
  const invalid = structuredClone(device);
  invalid.dynamic_params.switching_curves!.crss_pF = [[1,100],[1,300]];
  assert.match(parseImportedMosJson(JSON.stringify(invalid)).error!,/crss_pF/);
});

test('incomplete coverage falls back to original loss model', () => {
  const partial = structuredClone(device);
  partial.dynamic_params.switching_curves = {crss_pF:[[0,100],[5,50]],transfer:curves.transfer!.slice(1)};
  assert.deepEqual(evaluateDevice(partial,config).typ!.parts,evaluateDevice(DEFAULT_DEVICES[0],config).typ!.parts);
});
