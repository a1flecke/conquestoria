"""Cue specs and the prompts built from them.

Each kind has a fixed brief. The war brief was chosen by the owner's ear after two failures: restyling a peace track kept
its calm melody, and "loud, relentless, driving snares and staccato strings" at 138 BPM sounded like a film training montage.
"""

from __future__ import annotations

KINDS = ('peace', 'war', 'unrest', 'stinger')
REQUIRED = {'id': str, 'kind': str, 'title': str, 'setting': str, 'mood': str, 'instruments': str, 'key': str,
            'bpm': int, 'seconds': (int, float), 'lufs': (int, float)}

LOOPING = ('Instrumental only: no vocals, no choir, no speech. It loops for a long time under gameplay, so start at '
           'full texture with no quiet intro, keep a steady level throughout, and do not fade out or build to a final ending.')

BRIEFS = {
    'peace': 'Background score for the peaceful part of a historical strategy game. Melodic and purposeful, never distracting. '
             + LOOPING,
    'war': 'Orchestral score for the worst hour of a battle in a serious historical war film: violent, chaotic and '
           'frightening, with the weight and human cost of real war. Acoustic symphony orchestra in a large hall, in the '
           'tradition of twentieth-century concert music. Grinding dissonance and harmony that never resolves to comfort. '
           'Drums are heavy, irregular and uneven like artillery, never a groove. Strictly avoid: trailer music, sports or '
           'training montage energy, drum loops, a pop or rock backbeat, constant sixteenth-note string ostinatos, '
           'synthesizers, electric guitar, heroic or triumphant melodies, and uplifting chord changes. ' + LOOPING,
    'unrest': 'Tense underscore for a strategy game while the people are close to revolt. Uneasy, simmering and unresolved, '
              'with restless low pulses. Threatening but not a battle. ' + LOOPING,
    'stinger': 'A very short musical sting for a strategy game event. Instrumental only: no vocals, no speech. The complete '
               'musical statement happens immediately, on the first beat, and resolves within the first few seconds.',
}

DEFAULTS = {
    'peace': {'mood': 'hopeful but weighty', 'bpm': 92, 'seconds': 180, 'lufs': -18},
    'war': {'mood': 'violent, chaotic, desperate', 'bpm': 96, 'seconds': 150, 'lufs': -16},
    'unrest': {'mood': 'uneasy, simmering', 'bpm': 80, 'seconds': 120, 'lufs': -20},
    'stinger': {'mood': 'triumphant', 'bpm': 100, 'seconds': 5, 'lufs': -16},
}

LIMITS = {'stinger': (1, 25)}
LOOP_LIMITS = (60, 300)


def new_cue(cue_id: str, kind: str, theme: str) -> dict:
    return {'id': cue_id, 'kind': kind, 'title': cue_id.replace('_', ' ').title(),
            'setting': theme or 'TODO: the age and place this music belongs to',
            'instruments': 'TODO: lead instruments and percussion', 'key': 'D minor', **DEFAULTS[kind]}


def validate_cue(cue: object, cue_id: str) -> list[str]:
    if not isinstance(cue, dict):
        return ['must be a JSON object']
    problems = [f'"{key}" is missing or has the wrong type' for key, kind in REQUIRED.items()
                if not isinstance(cue.get(key), kind) or isinstance(cue.get(key), bool)]
    problems += [f'unknown field "{key}"' for key in cue if key not in REQUIRED]
    if problems:
        return problems
    if cue['id'] != cue_id:
        problems.append(f'"id" must be "{cue_id}"')
    if cue['kind'] not in KINDS:
        return [*problems, f'"kind" must be one of {", ".join(KINDS)}']
    problems += [f'"{key}" still has its TODO text' for key in ('setting', 'instruments') if cue[key].startswith('TODO')]
    low, high = LIMITS.get(cue['kind'], LOOP_LIMITS)
    if not low <= cue['seconds'] <= high:
        problems.append(f'"seconds" must be {low} to {high}')
    if not 40 <= cue['bpm'] <= 220:
        problems.append('"bpm" must be 40 to 220')
    if not -30 <= cue['lufs'] <= -12:
        problems.append('"lufs" must be -30 to -12')
    return problems


def build_prompt(cue: dict, note: str | None = None) -> str:
    lines = [
        BRIEFS[cue['kind']],
        f'Setting: {cue["setting"]}.',
        f'Mood: {cue["mood"]}.',
        f'Instruments: {cue["instruments"]}.',
        f'Key and tempo: {cue["key"]}, steady {cue["bpm"]} BPM.',
    ]
    if cue['kind'] != 'stinger':
        lines.append(f'Length: about {cue["seconds"]:.0f} seconds.')
    if note:
        lines.append(f'Most important change from the last take: {note.strip()}')
    return '\n'.join(lines)
