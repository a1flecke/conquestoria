import { describe, expect, it } from 'vitest';
import {
  drawImprovementTreatment,
  getImprovementTreatmentFamily,
} from '@/adapters/renderer/improvements/improvement-treatment';

class MockCanvasContext {
  operations: string[] = [];
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 0;
  beginPath(): void { this.operations.push('beginPath'); }
  moveTo(): void { this.operations.push('moveTo'); }
  lineTo(): void { this.operations.push('lineTo'); }
  closePath(): void { this.operations.push('closePath'); }
  arc(): void { this.operations.push('arc'); }
  rect(): void { this.operations.push('rect'); }
  fillRect(): void { this.operations.push('fillRect'); }
  strokeRect(): void { this.operations.push('strokeRect'); }
  fill(): void { this.operations.push('fill'); }
  strokeCalls: string[] = [];
  stroke(): void {
    this.operations.push('stroke');
    this.strokeCalls.push(this.strokeStyle);
  }
}

const IMPROVEMENTS = ['farm', 'mine', 'lumber_camp', 'watermill', 'plantation', 'pasture', 'camp', 'quarry'] as const;

describe('improvement terrain treatments', () => {
  it.each(IMPROVEMENTS)('draws %s as deterministic Canvas terrain geometry', improvement => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawImprovementTreatment(ctx, improvement, 0, 0, 48)).toBe(true);
    expect((ctx as unknown as MockCanvasContext).operations).toContain(`improvement-treatment:${improvement}`);
  });

  it('makes farms read as field rows rather than managed trees', () => {
    expect(getImprovementTreatmentFamily('farm')).toBe('field-rows');
    expect(getImprovementTreatmentFamily('lumber_camp')).toBe('managed-timber');
    expect(getImprovementTreatmentFamily('farm')).not.toBe(getImprovementTreatmentFamily('lumber_camp'));
  });

  it('puts a cultivated surface beneath the rows of a farm', () => {
    const canvas = new MockCanvasContext();
    drawImprovementTreatment(canvas as unknown as CanvasRenderingContext2D, 'farm', 0, 0, 48);

    expect(canvas.operations).toContain('fill');
    expect(canvas.operations.indexOf('fill')).toBeLessThan(canvas.operations.indexOf('stroke'));
  });

  it('draws the mill and its wheel without painting an extra watercourse', () => {
    const canvas = new MockCanvasContext();
    drawImprovementTreatment(canvas as unknown as CanvasRenderingContext2D, 'watermill', 0, 0, 48);

    expect(canvas.operations).toContain('fill');
    expect(canvas.operations).toContain('arc');
    expect(canvas.strokeCalls).not.toContain('rgba(83,151,190,0.78)');
  });

  it('renders Fort as a fortification treatment', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    expect(getImprovementTreatmentFamily('fort')).toBe('fortification');
    expect(drawImprovementTreatment(ctx, 'fort', 0, 0, 48)).toBe(true);
  });

  it('renders the Citadel tier as a distinct fortified marker', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;

    expect(drawImprovementTreatment(ctx, 'fort', 0, 0, 48, { tier: 'citadel' })).toBe(true);
    expect((ctx as unknown as MockCanvasContext).operations).toContain('fort-marker:citadel');
  });

  it('keeps the Fort marker distinct from a Citadel marker', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;

    drawImprovementTreatment(ctx, 'fort', 0, 0, 48, { tier: 'fort' });
    expect((ctx as unknown as MockCanvasContext).operations).toContain('fort-marker:fort');
    expect((ctx as unknown as MockCanvasContext).operations).not.toContain('fort-marker:citadel');
  });

  it('does not claim unknown improvements', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    expect(drawImprovementTreatment(ctx, 'unknown', 0, 0, 48)).toBe(false);
  });
});
