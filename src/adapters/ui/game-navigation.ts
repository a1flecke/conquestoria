import type { PanelId } from '@/application/panel-registry';

type TaskId = PanelId | 'next-unit' | 'icon-legend' | 'supply-overlay' | 'outliner' | 'pause-menu';

type TaskDefinition<Id extends TaskId> = {
  readonly id: Id;
  readonly label: string;
  readonly buttonId?: string;
  readonly title?: string;
  readonly shortcut?: string;
  readonly initiallyHidden?: boolean;
  readonly keepOpen?: boolean;
};

type DestinationDefinition<Id extends TaskId> = {
  readonly id: 'map' | 'empire' | 'diplomacy' | 'journal' | 'game';
  readonly label: string;
} & ({ readonly tasks: readonly TaskDefinition<Id>[] } | { readonly task: TaskDefinition<Id> });

export const GAME_NAVIGATION = [
  {
    id: 'map',
    label: 'Map',
    tasks: [
      { id: 'next-unit', label: 'Next Unit', buttonId: 'btn-next-unit', shortcut: 'N', initiallyHidden: true },
      { id: 'icon-legend', label: 'Map Legend', buttonId: 'btn-icon-legend', keepOpen: true },
      { id: 'supply-overlay', label: 'Supply Overlay', buttonId: 'btn-supply-overlay', keepOpen: true },
      { id: 'outliner', label: 'Outliner', buttonId: 'btn-desktop-outliner', shortcut: 'O', keepOpen: true },
      { id: 'wonder-atlas', label: 'Wonder Atlas', buttonId: 'btn-wonder-atlas' },
      { id: 'pirate-waters', label: 'Pirate Waters', buttonId: 'btn-pirate-waters', initiallyHidden: true },
    ],
  },
  {
    id: 'empire',
    label: 'Empire',
    tasks: [
      { id: 'city-overview', label: 'Cities' },
      { id: 'tech', label: 'Research', shortcut: 'T' },
      { id: 'marketplace', label: 'Trade' },
      { id: 'council', label: 'Council', shortcut: 'C' },
      { id: 'victory-progress', label: 'Goals', buttonId: 'btn-victory-progress' },
      { id: 'hall-of-fame', label: 'Hall of Fame', buttonId: 'btn-hall-of-fame', title: 'Great Generals — Hall of Fame', initiallyHidden: true },
    ],
  },
  {
    id: 'diplomacy',
    label: 'Diplomacy',
    tasks: [
      { id: 'diplomacy', label: 'Factions' },
      { id: 'espionage', label: 'Intel' },
    ],
  },
  {
    id: 'journal',
    label: 'Journal',
    task: { id: 'notification-log', label: 'Journal', buttonId: 'btn-notif-log', title: 'View message log' },
  },
  {
    id: 'game',
    label: 'Game',
    task: { id: 'pause-menu', label: 'Game', buttonId: 'btn-pause-menu', title: 'Pause menu' },
  },
] as const satisfies readonly DestinationDefinition<TaskId>[];

type ConfiguredDestination = typeof GAME_NAVIGATION[number];
export type NavigationTaskId = (
  Extract<ConfiguredDestination, { tasks: unknown }>['tasks'][number]
  | Extract<ConfiguredDestination, { task: unknown }>['task']
)['id'];

export type NavigationTask = TaskDefinition<NavigationTaskId>;
export type NavigationDestination = DestinationDefinition<NavigationTaskId>;
