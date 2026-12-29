import { createGameButton } from '@/adapters/ui/ui-kit';
import type { GovernancePresentation } from '@/systems/governance-presentation';
import type { GovernancePolicyId } from '@/systems/governance-types';

const FACTION_LABEL: Record<string, string> = {
  military: 'Military', merchants: 'Merchants', clergy: 'Clergy', commons: 'Commons',
};

export function createGovernancePanel(
  container: HTMLElement,
  presentation: GovernancePresentation,
  onTogglePolicy: (policyId: GovernancePolicyId, enabled: boolean) => void,
  onToggleGovernor: (cityId: string, assign: boolean) => void,
  onMoveGovernor: (fromCityId: string, toCityId: string) => void,
  onClose: () => void,
): HTMLElement {
  container.querySelector('#governance-panel')?.remove();
  document.getElementById('governance-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'governance-panel';
  panel.style.cssText = 'position:absolute;inset:0;background:rgba(10,10,20,0.92);z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;';

  const card = document.createElement('div');
  card.style.cssText = 'max-width:480px;width:100%;max-height:85vh;overflow-y:auto;background:rgba(24,22,16,0.98);border:1px solid rgba(232,193,112,0.4);border-radius:18px;padding:20px;color:#f4f1e8;';
  panel.appendChild(card);

  type GovernancePanelState = 'active' | 'closed';
  let panelState: GovernancePanelState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  const isPanelActive = (): boolean => panelState === 'active' && isMounted();

  const closeButton = createGameButton('✕', 'close');
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.style.cssText += 'float:right;font-size:20px;';
  closeButton.addEventListener('click', () => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    panel.remove();
    onClose();
  });
  card.appendChild(closeButton);

  const title = document.createElement('h2');
  title.textContent = 'Governance';
  title.style.cssText = 'margin:0 0 12px;font-size:20px;color:#e8c170;';
  card.appendChild(title);

  const postureLine = document.createElement('div');
  postureLine.textContent = `Posture: ${presentation.posture === 'autonomous' ? 'Autonomous (Federal Autonomy)' : 'Centralized'}`;
  postureLine.style.cssText = 'margin-bottom:6px;font-size:14px;';
  postureLine.title = 'Toggle Federal Autonomy from the top bar once Decolonization is researched.';
  card.appendChild(postureLine);

  const capacityLine = document.createElement('div');
  capacityLine.textContent = `Administrative capacity: ${presentation.loadTotal} / ${presentation.capacityTotal} used`;
  capacityLine.style.cssText = 'margin-bottom:8px;font-size:14px;opacity:0.9;';
  card.appendChild(capacityLine);

  const capPct = presentation.capacityTotal > 0
    ? Math.min(100, Math.round((presentation.loadTotal / presentation.capacityTotal) * 100))
    : 0;
  const capacityBar = document.createElement('div');
  capacityBar.setAttribute('role', 'progressbar');
  capacityBar.setAttribute('aria-label', 'Administrative capacity used');
  capacityBar.setAttribute('aria-valuemin', '0');
  capacityBar.setAttribute('aria-valuemax', String(presentation.capacityTotal));
  capacityBar.setAttribute('aria-valuenow', String(presentation.loadTotal));
  capacityBar.style.cssText = 'height:8px;border-radius:999px;background:rgba(255,255,255,0.12);overflow:hidden;margin-bottom:14px;';
  const capacityFill = document.createElement('div');
  capacityFill.style.cssText = `height:100%;width:${capPct}%;background:${capPct >= 100 ? '#d94a4a' : '#e8c170'};transition:width 0.15s ease;`;
  capacityBar.appendChild(capacityFill);
  card.appendChild(capacityBar);

  type GovernanceFilter = 'all' | 'policies' | 'governors';
  const activePolicyCount = presentation.policies.filter(p => p.active).length;
  const governedCount = presentation.governorCities.filter(c => c.governed).length;
  const filterBar = document.createElement('div');
  filterBar.dataset.governanceFilters = 'true';
  filterBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;';

  const policiesSection = document.createElement('section');
  policiesSection.dataset.governanceSection = 'policies';
  const governorsSection = document.createElement('section');
  governorsSection.dataset.governanceSection = 'governors';

  const filterDefs: Array<{ id: GovernanceFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'policies', label: `Policies (${activePolicyCount}/${presentation.policies.length})` },
    { id: 'governors', label: `Governors (${governedCount}/${presentation.governorCities.length})` },
  ];
  const filterButtons: HTMLButtonElement[] = [];
  let activeFilter: GovernanceFilter = 'all';

  const applyFilter = (next: GovernanceFilter): void => {
    if (!isPanelActive()) return;
    activeFilter = next;
    for (const btn of filterButtons) {
      const active = btn.dataset.governanceFilter === activeFilter;
      btn.setAttribute('aria-pressed', String(active));
      btn.style.background = active ? '#e8c170' : 'rgba(255,255,255,0.08)';
      btn.style.color = active ? '#1f1a12' : '#f4f1e8';
      btn.style.borderColor = active ? '#e8c170' : 'rgba(255,255,255,0.18)';
    }
    const showPolicies = activeFilter === 'all' || activeFilter === 'policies';
    const showGovernors = activeFilter === 'all' || activeFilter === 'governors';
    policiesSection.hidden = !showPolicies;
    policiesSection.style.display = showPolicies ? '' : 'none';
    governorsSection.hidden = !showGovernors;
    governorsSection.style.display = showGovernors ? '' : 'none';
  };

  for (const def of filterDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.governanceFilter = def.id;
    btn.textContent = def.label;
    const active = def.id === activeFilter;
    btn.setAttribute('aria-pressed', String(active));
    btn.style.cssText = `min-height:44px;padding:0 12px;border-radius:999px;border:1px solid ${active ? '#e8c170' : 'rgba(255,255,255,0.18)'};background:${active ? '#e8c170' : 'rgba(255,255,255,0.08)'};color:${active ? '#1f1a12' : '#f4f1e8'};font-size:12px;font-weight:bold;cursor:pointer;`;
    btn.addEventListener('click', () => applyFilter(def.id));
    filterBar.appendChild(btn);
    filterButtons.push(btn);
  }
  card.appendChild(filterBar);

  const policiesTitle = document.createElement('div');
  policiesTitle.textContent = 'Policies:';
  policiesTitle.style.cssText = 'font-weight:bold;margin:6px 0 8px;';
  policiesSection.appendChild(policiesTitle);

  for (const policy of presentation.policies) {
    const row = document.createElement('div');
    row.style.cssText = 'margin-bottom:12px;padding:10px;border:1px solid rgba(255,255,255,0.12);border-radius:10px;';

    const nameLine = document.createElement('div');
    nameLine.textContent = `${policy.name} (load ${policy.loadCost})`;
    nameLine.style.cssText = 'font-weight:bold;margin-bottom:4px;';
    row.appendChild(nameLine);

    const descLine = document.createElement('div');
    descLine.textContent = policy.description;
    descLine.style.cssText = 'font-size:12px;opacity:0.85;margin-bottom:4px;';
    row.appendChild(descLine);

    const factionLine = document.createElement('div');
    const pleasesText = policy.pleases.map(f => FACTION_LABEL[f] ?? f).join(', ');
    const angersText = policy.angers.map(f => FACTION_LABEL[f] ?? f).join(', ');
    factionLine.textContent = `Pleases: ${pleasesText} · Angers: ${angersText}`;
    factionLine.style.cssText = 'font-size:12px;opacity:0.75;margin-bottom:8px;';
    row.appendChild(factionLine);

    const toggleButton = createGameButton(
      policy.active ? 'Repeal' : 'Adopt',
      policy.active ? 'danger' : 'primary',
      { disabled: !policy.canToggle },
    );
    if (!policy.canToggle && policy.lockedUntilTurn !== null) {
      toggleButton.title = `Locked until turn ${policy.lockedUntilTurn}.`;
    } else if (!policy.canToggle && !policy.active) {
      toggleButton.title = 'Not enough governance capacity.';
    }
    toggleButton.addEventListener('click', () => {
      if (!isPanelActive()) return;
      onTogglePolicy(policy.id, !policy.active);
    });
    row.appendChild(toggleButton);

    policiesSection.appendChild(row);
  }
  card.appendChild(policiesSection);

  const governorsTitle = document.createElement('div');
  governorsTitle.textContent = 'Governors:';
  governorsTitle.style.cssText = 'font-weight:bold;margin:16px 0 8px;';
  governorsSection.appendChild(governorsTitle);

  if (presentation.governorCities.length === 0) {
    const none = document.createElement('div');
    none.textContent = 'No cities to govern.';
    none.style.cssText = 'font-size:12px;opacity:0.7;';
    governorsSection.appendChild(none);
  }

  for (const governorCity of presentation.governorCities) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;padding:8px 10px;border:1px solid rgba(255,255,255,0.12);border-radius:10px;';

    const label = document.createElement('div');
    label.textContent = `${governorCity.cityName} — pressure ${governorCity.pressure}${governorCity.governed ? ' (governed)' : ''}`;
    label.style.cssText = 'font-size:13px;';
    row.appendChild(label);

    const toggleButton = createGameButton(
      governorCity.governed ? 'Remove' : 'Assign',
      governorCity.governed ? 'danger' : 'primary',
      { disabled: !governorCity.canToggle },
    );
    if (!governorCity.canToggle && governorCity.lockedUntilTurn !== null) {
      toggleButton.title = `Locked until turn ${governorCity.lockedUntilTurn}.`;
    } else if (!governorCity.canToggle && !governorCity.governed) {
      toggleButton.title = 'Not enough governance capacity.';
    }
    toggleButton.addEventListener('click', () => {
      if (!isPanelActive()) return;
      onToggleGovernor(governorCity.cityId, !governorCity.governed);
    });
    row.appendChild(toggleButton);

    governorsSection.appendChild(row);

    if (governorCity.governed) {
      const destinations = presentation.governorCities.filter(
        c => c.cityId !== governorCity.cityId && !c.governed && c.canToggle,
      );
      if (destinations.length > 0) {
        const moveRow = document.createElement('div');
        moveRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin:-4px 0 8px 10px;';

        const select = document.createElement('select');
        select.setAttribute('aria-label', `Move governor from ${governorCity.cityName} to`);
        select.style.cssText = 'flex:1;background:rgba(0,0,0,0.3);color:#f4f1e8;border:1px solid rgba(255,255,255,0.2);border-radius:6px;padding:0 10px;min-height:44px;';
        for (const destination of destinations) {
          const option = document.createElement('option');
          option.value = destination.cityId;
          option.textContent = destination.cityName;
          select.appendChild(option);
        }
        moveRow.appendChild(select);

        const moveButton = createGameButton('Move', 'secondary', { disabled: !governorCity.canToggle });
        if (!governorCity.canToggle && governorCity.lockedUntilTurn !== null) {
          moveButton.title = `Locked until turn ${governorCity.lockedUntilTurn}.`;
        }
        moveButton.addEventListener('click', () => {
          if (!isPanelActive()) return;
          onMoveGovernor(governorCity.cityId, select.value);
        });
        moveRow.appendChild(moveButton);

        governorsSection.appendChild(moveRow);
      }
    }
  }
  card.appendChild(governorsSection);

  container.appendChild(panel);
  wasConnected = panel.isConnected;
  return panel;
}
