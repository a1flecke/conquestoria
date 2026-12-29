import type { DominationPanelModel } from '@/systems/domination-types';
import type { LegacyPathCardModel, LegacyVictoryHubModel } from '@/systems/legacy-victory-presentation';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { DominationPanelCallbacks, VictoryProgressSection } from '@/application/panel-views-port';

export type { VictoryProgressSection };

function createProgressSection(model: VictoryProgressSection): HTMLElement {
  const section = document.createElement('section');
  section.setAttribute('aria-label', model.title);
  section.style.cssText = 'background:#27252f;border:1px solid #625440;border-radius:8px;padding:10px 12px;margin:12px 0;';
  const headingRow = document.createElement('div');
  headingRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin:0 0 4px;';
  const heading = document.createElement('h3');
  heading.textContent = model.title;
  heading.style.cssText = 'color:#ffdb9d;margin:0;';
  const milestoneBadge = document.createElement('span');
  milestoneBadge.dataset.milestoneBadge = 'true';
  milestoneBadge.textContent = 'Strategic Milestone — does not end the game';
  milestoneBadge.style.cssText = 'font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:#323042;color:#d6d2e8;border:1px solid #575270;';
  headingRow.append(heading, milestoneBadge);
  const subtitle = document.createElement('p');
  subtitle.textContent = model.subtitle;
  const statuses = document.createElement('dl');
  statuses.style.margin = '6px 0 0';
  for (const row of model.rows) {
    const pair = document.createElement('div');
    pair.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;column-gap:12px;padding:6px 0;border-top:1px solid #534a49;';
    const label = document.createElement('dt');
    label.textContent = row.label;
    label.style.color = '#e6dfd7';
    const status = document.createElement('dd');
    status.textContent = row.status;
    status.style.cssText = 'margin:0;font-weight:600;';
    pair.append(label, status);
    statuses.appendChild(pair);
  }
  section.append(headingRow, subtitle, statuses);
  return section;
}

function createLegacyPathCard(
  card: LegacyPathCardModel,
  callbacks: DominationPanelCallbacks,
): HTMLElement {
  const article = document.createElement('article');
  article.dataset.legacyPath = card.pathId;
  article.dataset.stage = String(card.liveStage);
  article.setAttribute('aria-label', card.title);
  article.style.cssText = [
    'background:#23212c;border:1px solid #5c4f3d;border-radius:10px;',
    'padding:12px;margin:10px 0;display:flex;flex-direction:column;gap:8px;',
  ].join('');

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;';

  const title = document.createElement('h3');
  title.textContent = `${card.icon} ${card.title}`;
  title.style.cssText = 'margin:0;font-size:16px;color:#ffdb9d;';

  const stagePill = document.createElement('span');
  stagePill.textContent = card.liveStage === 3
    ? 'Stage 3 / 3 — Victory!'
    : `Stage ${card.liveStage} / 3 — ${card.currentStageName}`;
  stagePill.style.cssText = [
    'font-size:12px;font-weight:700;padding:3px 8px;border-radius:999px;',
    card.liveStage >= 2
      ? 'background:#4b3b18;color:#ffd166;border:1px solid #d4a33a;'
      : 'background:#323042;color:#d6d2e8;border:1px solid #575270;',
  ].join('');
  header.append(title, stagePill);

  const tagline = document.createElement('p');
  tagline.textContent = card.tagline;
  tagline.style.cssText = 'margin:0;font-size:13px;color:#d9d5e3;line-height:1.4;';

  // Visual 3-stage bar
  const stageBar = document.createElement('div');
  stageBar.style.cssText = 'display:flex;gap:6px;align-items:center;';
  for (const step of [1, 2, 3] as const) {
    const seg = document.createElement('div');
    const reached = card.liveStage >= step;
    seg.style.cssText = [
      'flex:1;height:6px;border-radius:999px;',
      reached ? 'background:#e8c170;' : 'background:#3b384c;',
    ].join('');
    stageBar.appendChild(seg);
  }

  article.append(header, tagline, stageBar);

  // Rival Stage-2 warnings (viewer-safe: unmet rivals are never present in card.knownRivalContenders)
  for (const rival of card.knownRivalContenders) {
    const alert = document.createElement('p');
    alert.setAttribute('role', 'status');
    alert.dataset.rivalContender = rival.civId;
    alert.textContent = `⚠️ Contender Alert: ${rival.civName} has reached Stage ${rival.stage} in ${card.title}!`;
    alert.style.cssText = 'margin:0;padding:6px 8px;border-radius:6px;background:rgba(255,209,102,0.14);border:1px solid #d4a33a;color:#ffd166;font-size:13px;font-weight:700;';
    article.appendChild(alert);
  }

  // Active mid-game rewards
  if (card.activeRewards.length > 0) {
    const rewardsBox = document.createElement('div');
    rewardsBox.style.cssText = 'font-size:12px;color:#9ef0b5;background:rgba(46,125,75,0.18);border:1px solid rgba(116,214,148,0.35);border-radius:6px;padding:6px 8px;';
    rewardsBox.textContent = `Active Bonus: ${card.activeRewards.map(r => `${r.title} (${r.summary})`).join(' • ')}`;
    article.appendChild(rewardsBox);
  }

  // Next stage checklist
  if (card.nextStageName && card.criteria.length > 0) {
    const nextHeading = document.createElement('div');
    nextHeading.textContent = `Next Goal — ${card.nextStageName}:`;
    nextHeading.style.cssText = 'font-size:13px;font-weight:700;color:#fff;';
    article.appendChild(nextHeading);

    const list = document.createElement('ul');
    list.style.cssText = 'list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px;';
    for (const item of card.criteria) {
      const li = document.createElement('li');
      li.dataset.criterion = item.id;
      li.dataset.met = String(item.met);
      li.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px;font-size:13px;padding:3px 0;border-top:1px solid rgba(255,255,255,0.08);';
      const left = document.createElement('span');
      left.textContent = `${item.met ? '✅' : '○'} ${item.label}`;
      left.style.color = item.met ? '#9ef0b5' : '#e6dfd7';
      const right = document.createElement('span');
      right.textContent = item.currentText;
      right.style.cssText = `font-weight:600;color:${item.met ? '#9ef0b5' : '#ffd166'};`;
      li.append(left, right);
      list.appendChild(li);
    }
    article.appendChild(list);

    if (card.nextReward) {
      const rewardPreview = document.createElement('p');
      rewardPreview.textContent = `Stage Reward: ${card.nextReward.title} — ${card.nextReward.summary}`;
      rewardPreview.style.cssText = 'margin:0;font-size:12px;color:#b9b3cc;';
      article.appendChild(rewardPreview);
    }
  }

  // 1-tap action button
  const actionBtn = createGameButton(card.actionLabel, 'secondary');
  actionBtn.dataset.legacyAction = card.pathId;
  actionBtn.addEventListener('click', () => {
    if (callbacks.onOpenLegacyRoute) {
      callbacks.onOpenLegacyRoute(card.actionRoute);
    } else if (card.actionRoute === 'diplomacy') {
      callbacks.onOpenDiplomacy();
    }
  });
  article.appendChild(actionBtn);

  return article;
}

/** Renders a viewer-safe value model; this UI has no access to GameState. */
export function createVictoryProgressPanel(
  model: DominationPanelModel,
  callbacks: DominationPanelCallbacks,
  additionalProgress?: VictoryProgressSection,
  legacyHub?: LegacyVictoryHubModel,
): HTMLElement {
  type VictoryProgressPanelState = 'active' | 'closed';
  let panelState: VictoryProgressPanelState = 'active';
  const guardedCallbacks: DominationPanelCallbacks = {
    onClose: () => {
      if (panelState !== 'active') return;
      panelState = 'closed';
      callbacks.onClose();
    },
    onOpenDiplomacy: () => {
      if (panelState !== 'active') return;
      callbacks.onOpenDiplomacy();
    },
    onOpenCity: cityId => {
      if (panelState !== 'active') return;
      callbacks.onOpenCity(cityId);
    },
    onOpenEspionage: () => {
      if (panelState !== 'active') return;
      callbacks.onOpenEspionage();
    },
    ...(callbacks.onOpenTech ? {
      onOpenTech: () => {
        if (panelState !== 'active') return;
        callbacks.onOpenTech?.();
      },
    } : {}),
    ...(callbacks.onOpenLegacyRoute ? {
      onOpenLegacyRoute: route => {
        if (panelState !== 'active') return;
        callbacks.onOpenLegacyRoute?.(route);
      },
    } : {}),
  };

  const panel = document.createElement('section');
  panel.id = 'victory-progress-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Victory progress');
  panel.style.cssText = 'position:absolute;inset:0;z-index:30;display:flex;flex-direction:column;background:rgba(15,15,25,0.97);color:#fff;padding:16px;box-sizing:border-box;';

  const heading = document.createElement('h2');
  heading.textContent = legacyHub ? 'Victory Goals' : 'Victory progress';
  heading.style.margin = '0 0 8px';
  panel.appendChild(heading);

  const needsScrollContainer = Boolean(additionalProgress || legacyHub);
  const content = needsScrollContainer ? document.createElement('div') : panel;
  if (needsScrollContainer) {
    content.style.cssText = 'min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;padding-right:4px;';
    panel.appendChild(content);
  }

  if (legacyHub) {
    const intro = document.createElement('p');
    intro.textContent = 'Win your way! Complete any one of the 5 paths below — or sign a Legacy Pact with an Ally to win together.';
    intro.style.cssText = 'margin:0 0 10px;font-size:13px;color:#d6d2e8;line-height:1.4;';
    content.appendChild(intro);

    if (additionalProgress) {
      content.append(createProgressSection(additionalProgress));
    }

    if (legacyHub.legacyPactPartners.length > 0) {
      const pactBanner = document.createElement('div');
      pactBanner.setAttribute('role', 'status');
      pactBanner.dataset.legacyPactBanner = 'true';
      pactBanner.style.cssText = 'background:rgba(104,176,255,0.14);border:1px solid #68b0ff;border-radius:8px;padding:8px 10px;margin:0 0 10px;font-size:13px;color:#d6ebff;';
      const partnerText = legacyHub.legacyPactPartners
        .map(p => `${p.civName} (Stage ${p.bestStage}/3${p.bestStage >= 2 ? ' — Co-Win Ready' : ' — needs Stage 2+'})`)
        .join(', ');
      pactBanner.textContent = `🤝 Active Legacy Pact: ${partnerText}`;
      content.appendChild(pactBanner);
    }

    for (const card of legacyHub.legacyPaths) {
      content.appendChild(createLegacyPathCard(card, guardedCallbacks));
    }

    // Science Victory card
    const scienceCard = document.createElement('article');
    scienceCard.dataset.victoryPath = 'science';
    scienceCard.style.cssText = 'background:#23212c;border:1px solid #5c4f3d;border-radius:10px;padding:12px;margin:10px 0;display:flex;flex-direction:column;gap:6px;';
    const scienceTitle = document.createElement('h3');
    scienceTitle.textContent = `${legacyHub.sciencePath.icon} ${legacyHub.sciencePath.title}`;
    scienceTitle.style.cssText = 'margin:0;font-size:16px;color:#ffdb9d;';
    const scienceTag = document.createElement('p');
    scienceTag.textContent = legacyHub.sciencePath.tagline;
    scienceTag.style.cssText = 'margin:0;font-size:13px;color:#d9d5e3;';
    const scienceStatus = document.createElement('p');
    scienceStatus.textContent = legacyHub.sciencePath.statusText;
    scienceStatus.style.cssText = 'margin:0;font-size:13px;color:#fff;';
    scienceCard.append(scienceTitle, scienceTag, scienceStatus);
    if (legacyHub.sciencePath.knownRivalWarning) {
      const warn = document.createElement('p');
      warn.setAttribute('role', 'status');
      warn.textContent = `⚠️ ${legacyHub.sciencePath.knownRivalWarning}`;
      warn.style.cssText = 'margin:0;color:#ffd166;font-size:13px;font-weight:700;';
      scienceCard.appendChild(warn);
    }
    if (guardedCallbacks.onOpenTech) {
      const techBtn = createGameButton('Open Tech Tree', 'secondary');
      techBtn.addEventListener('click', guardedCallbacks.onOpenTech);
      scienceCard.appendChild(techBtn);
    }
    content.appendChild(scienceCard);
  }

  if (needsScrollContainer) {
    const dominationHeading = document.createElement('h3');
    dominationHeading.textContent = legacyHub ? '⚔️ Domination' : 'Domination';
    dominationHeading.style.cssText = 'margin:12px 0 4px;color:#ffdb9d;';
    content.append(dominationHeading);
  }

  for (const text of [
    model.ruleText,
    model.ownStatusText,
    `Under your rule: ${model.ownVassalCount} vassal${model.ownVassalCount === 1 ? '' : 's'}. Defeats you have confirmed: ${model.ownEarnedDefeatCount}.`,
  ]) {
    const line = document.createElement('p');
    line.textContent = text;
    content.appendChild(line);
  }
  if (additionalProgress && !legacyHub) content.append(createProgressSection(additionalProgress));

  const rows = document.createElement('div');
  rows.setAttribute('aria-label', 'Known empire reports');
  rows.style.cssText = 'min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;border:1px solid rgba(255,255,255,0.2);border-radius:8px;padding:8px;';
  if (model.rows.length === 0) {
    const empty = document.createElement('p');
    empty.textContent = 'No rival reports yet.';
    rows.appendChild(empty);
  }
  for (const row of model.rows) {
    const item = document.createElement('article');
    item.dataset.civId = row.civId;
    item.dataset.evidence = row.evidence;
    item.dataset.warning = String(row.warning);
    item.style.cssText = 'padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.12);';
    const title = document.createElement('strong');
    title.textContent = row.civName;
    const text = document.createElement('p');
    text.textContent = row.text;
    text.style.margin = '4px 0 0';
    item.append(title, text);
    if (row.warning) {
      const warning = document.createElement('p');
      warning.textContent = 'Near Domination victory';
      warning.setAttribute('role', 'status');
      warning.style.cssText = 'margin:4px 0 0;color:#ffd166;font-weight:700;';
      item.appendChild(warning);
    }
    rows.appendChild(item);
  }
  content.appendChild(rows);

  const uncertainty = document.createElement('p');
  uncertainty.textContent = model.uncertaintyText;
  uncertainty.style.opacity = '0.8';
  content.appendChild(uncertainty);

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
  if (needsScrollContainer) actions.style.marginTop = '8px';
  if (model.guidance.kind === 'diplomacy') {
    const button = createGameButton(model.guidance.text, 'secondary');
    button.addEventListener('click', guardedCallbacks.onOpenDiplomacy);
    actions.appendChild(button);
  } else if (model.guidance.kind === 'owned-city') {
    const cityId = model.guidance.cityId;
    const button = createGameButton(model.guidance.text, 'secondary');
    button.addEventListener('click', () => guardedCallbacks.onOpenCity(cityId));
    actions.appendChild(button);
  } else if (model.guidance.kind === 'espionage') {
    const button = createGameButton(model.guidance.text, 'secondary');
    button.addEventListener('click', guardedCallbacks.onOpenEspionage);
    actions.appendChild(button);
  } else {
    const guidance = document.createElement('span');
    guidance.textContent = model.guidance.text;
    actions.appendChild(guidance);
  }
  const close = createGameButton('Close', 'close');
  close.addEventListener('click', guardedCallbacks.onClose);
  actions.appendChild(close);
  panel.appendChild(actions);
  return panel;
}
