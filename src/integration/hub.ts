/**
 * Explicit Cross-Module Snapshot Hub for Thermal Simulation & Cross-Workspace Flows
 *
 * Follows WAVE-Design-v1.1 Maintenance Rule #4:
 * - Only explicit user actions ("发送 / 填入 / 导入 / 选管 / 对账") push immutable snapshots here.
 * - Listeners receive read-only availability notifications (never auto-overwrite active edits).
 * - Pure in-memory (no DOM, no localStorage, safe to use in headless Node tests).
 */

import type {
  DynoOperatingPointSnapshot,
  ExtractedRcSlotPayload,
  MeasuredLossSnapshot,
  PowerTempModel,
} from '../contracts/thermalContracts';

export interface ThermalSimHubSnapshot {
  projectRevision: number;
  revision: number;
  powerModels: PowerTempModel[];
  /** Distinguishes one-by-one single MOS pushes from explicit multi-MOS batch comparison pushes. */
  lastPowerPushKind: 'none' | 'single' | 'batch';
  /** Model IDs pushed together in the latest explicit batch comparison push. */
  lastPowerBatchModelIds: string[];
  /** Monotonic counter incremented on every explicit power model push (single or batch). */
  powerPushSeq: number;
  extractedRcSlots: ExtractedRcSlotPayload[];
  latestDynoOperatingPoint: DynoOperatingPointSnapshot | null;
  latestMeasuredLoss: MeasuredLossSnapshot | null;
}

type HubListener = (snap: ThermalSimHubSnapshot) => void;

export class ThermalSimSnapshotHub {
  private projectRevision = 0;
  private revision = 0;
  private powerModels: PowerTempModel[] = [];
  private lastPowerPushKind: 'none' | 'single' | 'batch' = 'none';
  private lastPowerBatchModelIds: string[] = [];
  private powerPushSeq = 0;
  private extractedRcSlots: ExtractedRcSlotPayload[] = [];
  private latestDynoOperatingPoint: DynoOperatingPointSnapshot | null = null;
  private latestMeasuredLoss: MeasuredLossSnapshot | null = null;
  private listeners = new Set<HubListener>();

  public getSnapshot(): ThermalSimHubSnapshot {
    return structuredClone({
      projectRevision: this.projectRevision,
      revision: this.revision,
      powerModels: this.powerModels,
      lastPowerPushKind: this.lastPowerPushKind,
      lastPowerBatchModelIds: this.lastPowerBatchModelIds,
      powerPushSeq: this.powerPushSeq,
      extractedRcSlots: this.extractedRcSlots,
      latestDynoOperatingPoint: this.latestDynoOperatingPoint,
      latestMeasuredLoss: this.latestMeasuredLoss,
    });
  }

  public subscribe(listener: HubListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.revision += 1;

    for (const fn of this.listeners) {
      try {
        fn(this.getSnapshot());
      } catch {
        // isolate listener errors
      }
    }
  }

  public pushPowerModel(model: PowerTempModel): PowerTempModel {
    const cloned: PowerTempModel = {
      ...structuredClone(model),
      points: model.points.map((p) => ({ ...p })),
      revision: Math.max(model.revision || 0, this.powerModels.find(x=>x.id===model.id)?.revision ?? 0) + 1,
    };
    const idx = this.powerModels.findIndex((m) => m.id === cloned.id);
    if (idx >= 0) {
      this.powerModels = [
        cloned,
        ...this.powerModels.filter((_, i) => i !== idx),
      ].slice(0, 30);
    } else {
      this.powerModels = [cloned, ...this.powerModels].slice(0, 30);
    }
    this.lastPowerPushKind = 'single';
    this.lastPowerBatchModelIds = [];
    this.powerPushSeq += 1;
    this.emit();
    return structuredClone(cloned);
  }

  public pushPowerModelsBatch(
    models: PowerTempModel[],
    opts?: { triggerCompare?: boolean },
  ): PowerTempModel[] {
    const pushed: PowerTempModel[] = [];
    for (let i = models.length - 1; i >= 0; i--) {
      const m = models[i];
      const cloned: PowerTempModel = {
        ...structuredClone(m),
        points: m.points.map((p) => ({ ...p })),
        revision: Math.max(m.revision || 0, this.powerModels.find(x=>x.id===m.id)?.revision ?? 0) + 1,
      };
      const idx = this.powerModels.findIndex((x) => x.id === cloned.id);
      if (idx >= 0) {
        this.powerModels = [cloned, ...this.powerModels.filter((_, j) => j !== idx)].slice(0, 30);
      } else {
        this.powerModels = [cloned, ...this.powerModels].slice(0, 30);
      }
      pushed.unshift(cloned);
    }
    const shouldCompare = opts?.triggerCompare !== false && pushed.length >= 2;
    this.lastPowerPushKind = shouldCompare ? 'batch' : pushed.length > 0 ? 'single' : 'none';
    this.lastPowerBatchModelIds = shouldCompare ? pushed.map((m) => m.id) : [];
    this.powerPushSeq += 1;
    this.emit();
    return structuredClone(pushed);
  }

  public pushExtractedRcSlot(slot: ExtractedRcSlotPayload): ExtractedRcSlotPayload {
    const cloned: ExtractedRcSlotPayload = {
      ...structuredClone(slot),
      cauerStages: slot.cauerStages.map((s) => ({ ...s })),
      fosterStages: slot.fosterStages.map((s) => ({ ...s })),
      revision: Math.max(slot.revision || 0, this.extractedRcSlots.find(x=>x.id===slot.id)?.revision ?? 0) + 1,
    };
    const idx = this.extractedRcSlots.findIndex((s) => s.id === cloned.id);
    if (idx >= 0) {
      this.extractedRcSlots = [
        cloned,
        ...this.extractedRcSlots.filter((_, i) => i !== idx),
      ].slice(0, 24);
    } else {
      this.extractedRcSlots = [cloned, ...this.extractedRcSlots].slice(0, 24);
    }
    this.emit();
    return structuredClone(cloned);
  }

  public pushDynoOperatingPoint(snapshot: DynoOperatingPointSnapshot): DynoOperatingPointSnapshot {
    const nextRev = (this.latestDynoOperatingPoint?.revision ?? 0) + 1;
    const cloned: DynoOperatingPointSnapshot = {
      ...structuredClone(snapshot),
      revision: nextRev,
      warnings: [...snapshot.warnings],
      stallPhaseCurrentsA: snapshot.stallPhaseCurrentsA
        ? { ...snapshot.stallPhaseCurrentsA }
        : undefined,
    };
    this.latestDynoOperatingPoint = cloned;
    this.emit();
    return structuredClone(cloned);
  }

  public pushMeasuredLoss(snapshot: MeasuredLossSnapshot): MeasuredLossSnapshot {
    const nextRev = (this.latestMeasuredLoss?.revision ?? 0) + 1;
    const cloned: MeasuredLossSnapshot = {
      ...structuredClone(snapshot),
      revision: nextRev,
    };
    this.latestMeasuredLoss = cloned;
    this.emit();
    return structuredClone(cloned);
  }

  public removePowerModel(id: string): void {
    this.powerModels = this.powerModels.filter((m) => m.id !== id);
    this.lastPowerBatchModelIds = this.lastPowerBatchModelIds.filter((x) => x !== id);
    if (this.lastPowerPushKind === 'batch' && this.lastPowerBatchModelIds.length < 2) {
      this.lastPowerPushKind = this.powerModels.length > 0 ? 'single' : 'none';
    }
    this.emit();
  }

  public clearPowerModels(): void {
    if (this.powerModels.length === 0) return;
    this.powerModels = [];
    this.lastPowerPushKind = 'none';
    this.lastPowerBatchModelIds = [];
    this.emit();
  }

  public removeExtractedRcSlot(id: string): void {
    this.extractedRcSlots = this.extractedRcSlots.filter((s) => s.id !== id);
    this.emit();
  }

  public clearExtractedRcSlots(): void {
    if (this.extractedRcSlots.length === 0) return;
    this.extractedRcSlots = [];
    this.emit();
  }

  public clearDynoOperatingPoint(): void {
    if (this.latestDynoOperatingPoint === null) return;
    this.latestDynoOperatingPoint = null;
    this.emit();
  }

  public clearForTests(): void {this.beginProject();}
  public beginProject(): void {
    this.projectRevision++;
    this.powerModels = [];
    this.lastPowerPushKind = 'none';
    this.lastPowerBatchModelIds = [];
    this.extractedRcSlots = [];
    this.latestDynoOperatingPoint = null;
    this.latestMeasuredLoss = null;
    this.emit();
  }
}

export const thermalSimHub = new ThermalSimSnapshotHub();
