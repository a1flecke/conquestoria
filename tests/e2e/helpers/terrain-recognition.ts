import { expect, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HexCoord } from '@/kernel/hex';
import { workScreenPoint } from './terrain-motion-perf';

export const promptVersion = 'terrain-recognition-v1';
export type Point = { x: number; y: number };
export type Answer = 'yes' | 'no' | 'uncertain';
export type Question = { id: string; image: string; prompt: string; markers: readonly Point[] };
export type KeyEntry = {
  id: string; build: string; sha: string; fixture: string; viewport: string; zoom: string;
  motion: string; task: string; edgeContrast?: number; expected: Exclude<Answer, 'uncertain'>;
};

export function classifyAnswer(answer: unknown, expected: KeyEntry['expected']) {
  if (answer === undefined) return 'missing';
  if (answer === 'uncertain') return 'uncertain';
  if (answer !== 'yes' && answer !== 'no') throw new Error('Invalid recognition answer');
  return answer === expected ? 'correct' : 'wrong';
}

export function scoreRecognition(entries: readonly KeyEntry[], responses: unknown) {
  if (!responses || typeof responses !== 'object' || !('model' in responses)
    || typeof responses.model !== 'string' || !responses.model.trim()
    || !('promptVersion' in responses) || responses.promptVersion !== promptVersion
    || !('answers' in responses) || !responses.answers || typeof responses.answers !== 'object'
    || Array.isArray(responses.answers)) {
    throw new Error('Expected a model identifier, matching promptVersion and an answers object');
  }
  const ids = new Set(entries.map(entry => entry.id));
  if (ids.size !== entries.length) throw new Error('Duplicate question ID in answer key');
  const answers = Object.entries(responses.answers);
  if (answers.some(([id]) => !ids.has(id))) throw new Error('Response contains an unknown question ID');
  const byId = new Map(answers);
  const results = entries.map(entry => ({ ...entry, outcome: classifyAnswer(byId.get(entry.id), entry.expected) }));
  const counts = new Map<string, Record<string, number>>();
  for (const row of results) {
    const group = [row.build, row.task, row.viewport, row.zoom, row.motion].join(' / ');
    const totals = counts.get(group) ?? { correct: 0, wrong: 0, uncertain: 0, missing: 0 };
    totals[row.outcome] = (totals[row.outcome] ?? 0) + 1;
    counts.set(group, totals);
  }
  return { model: responses.model, promptVersion, results, counts: Object.fromEntries(counts) };
}

export async function visibleCrossingEdge(page: Page, start: HexCoord, target: HexCoord): Promise<{ markers: readonly Point[]; contrast: number }> {
  const a = await workScreenPoint(page, start);
  const b = await workScreenPoint(page, target);
  const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const dx = (a.y - b.y) / (2 * Math.sqrt(3));
  const dy = (b.x - a.x) / (2 * Math.sqrt(3));
  // Sample the actual shared edge, including both vertices. HUD occlusion is
  // a separate failure from whether the artwork reads as a crossing.
  const samples = [-1, -0.5, 0, 0.5, 1].map(t => ({ x: center.x + dx * t, y: center.y + dy * t }));
  const { visible, contrast } = await page.evaluate(({ samples, normal }) => {
    const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas')!;
    const bounds = canvas.getBoundingClientRect();
    const context = canvas.getContext('2d')!;
    const visible = samples.map(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return hit === canvas || !!hit?.closest('#sprite-overlay');
    });
    if (visible.some(point => !point)) return { visible, contrast: 0 };
    const rgb = ({ x, y }: Point) => context.getImageData(
      Math.floor((x - bounds.x) * canvas.width / bounds.width),
      Math.floor((y - bounds.y) * canvas.height / bounds.height), 1, 1,
    ).data;
    // Compare both halves of the edge with terrain on either side. Exclude
    // the center so a road stroke does not dominate the sample.
    const contrasts = [samples[1]!, samples[3]!].map(point => {
      const center = rgb(point);
      const left = rgb({ x: point.x - normal.x, y: point.y - normal.y });
      const right = rgb({ x: point.x + normal.x, y: point.y + normal.y });
      return Math.hypot(...[0, 1, 2].map(i => center[i]! - (left[i]! + right[i]!) / 2));
    });
    return { visible, contrast: contrasts.reduce((sum, value) => sum + value, 0) / contrasts.length };
  }, { samples, normal: { x: (b.x - a.x) * 0.12, y: (b.y - a.y) * 0.12 } });
  expect(visible, 'The entire surveyed edge must be inside the unobscured game view').toEqual(samples.map(() => true));
  const viewport = page.viewportSize()!;
  const markers = [samples[0]!, samples[4]!].map(({ x, y }) => ({ x: x / viewport.width, y: y / viewport.height }));
  return { markers, contrast: Math.round(contrast * 10) / 10 };
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]!));

export function writeReviewPage(directory: string, questions: readonly Question[]) {
  // The SVG adds reference markers in the review UI. The PNG stays an
  // unmodified capture of the real game and carries no answer metadata.
  const cards = questions.map(({ id, image, prompt, markers }) => `
<section><p>${escapeHtml(prompt)}</p><p>Choose yes, no, or uncertain. ID ${escapeHtml(id)}</p>
<div class="frame"><img src="${escapeHtml(image)}" alt="Game screenshot">
<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">${markers.map(({ x, y }) =>
  `<circle cx="${x * 1000}" cy="${y * 1000}" r="10" fill="none" stroke="black" stroke-width="4" vector-effect="non-scaling-stroke"/>
   <circle cx="${x * 1000}" cy="${y * 1000}" r="10" fill="none" stroke="white" stroke-width="2" vector-effect="non-scaling-stroke"/>`).join('')}</svg>
</div></section>`);
  writeFileSync(join(directory, 'review.html'), `<!doctype html><html lang="en"><meta charset="utf-8">
<title>Terrain recognition</title><style>body{font:16px system-ui;background:#171c22;color:white}
section{margin:2rem auto;max-width:1000px}.frame{position:relative;width:fit-content;max-width:100%}
img{display:block;max-width:100%;max-height:720px}svg{position:absolute;inset:0;width:100%;height:100%}</style>
<main><h1>Terrain recognition</h1>${cards.join('\n')}</main></html>`);
}

export function readReviewRecords<T>(directory: string, files: readonly string[]): T[] {
  return files.flatMap(file => JSON.parse(readFileSync(join(directory, file), 'utf8')) as T[]);
}
