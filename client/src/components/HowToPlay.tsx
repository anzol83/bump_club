import { PLACEMENT_POINTS, POINTS_PER_KNOCKOUT, SESSION_TIE_BREAK } from '../game/scoring';

/**
 * The rules, in the order a new player needs them. Plain text on purpose: it's a game manual,
 * not a marketing page. Keep in sync with the server (scoring, timers) — the numbers come from
 * game/scoring.ts where possible.
 */
const SECTIONS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: 'Get a game going',
    items: [
      ['Create a room', 'Tap Create room and pick a name. You are the host.'],
      ['Bring friends', 'Send the invite link or the 6-letter code. 2–8 players, from anywhere.'],
      ['Pick a length', 'The host chooses 10, 20 or 30 rounds in the lobby, then starts the session.'],
    ],
  },
  {
    title: 'A round',
    items: [
      ['Survive', 'Everyone spawns on a ring. Fall outside the arena and you are out for the round. The arena shrinks after 30 s (20 s in a 1v1).'],
      ['Bump people out', 'Move with WASD / arrows or the joystick. Dash with Space or BUMP (2 s cooldown) and hit someone mid-dash to send them flying.'],
    ],
  },
  {
    title: 'Points',
    items: [
      ['1st place', `+${PLACEMENT_POINTS.first} for the last one standing.`],
      ['2nd place', `+${PLACEMENT_POINTS.second} for the last one knocked out. 3rd place and below get no placement points.`],
      ['Knockouts', `+${POINTS_PER_KNOCKOUT} for every player you bump out. The point goes to whoever dashed them within the last second. Walking off, the shrinking edge or someone leaving gives nobody a point.`],
      ['Adding up', 'Round points = placement + knockouts. Every round adds to your session total.'],
      ['Winning the session', `Most points after the last round wins. ${SESSION_TIE_BREAK}`],
    ],
  },
  {
    title: 'Between rounds',
    items: [['Results, then go', 'You see the round placings, points and running totals. The next round starts by itself after 5 seconds.']],
  },
  {
    title: 'Stepping away',
    items: [
      ['Other tabs are fine', 'Switching tabs or apps does not take you out of the room. Your character just stands still, and can still be bumped.'],
      ['AFK', 'No input for 2 minutes and you are marked AFK next to your name. It is only a label: move or tap to clear it. You are never kicked for it.'],
      ['Joining late', 'You can join while a session is running. If a round is on, you watch it as a spectator and play from the next round. Your points count from the rounds you play.'],
      ['Lost connection', 'Your seat and points are held for 5 minutes. Reopen the page (or just wait) and you are back in. If the host drops, they get a minute before someone else takes over, and get control back when they return.'],
    ],
  },
  {
    title: 'Settings',
    items: [
      ['Joystick', 'Gear button → Small, Medium or Large, plus opacity. It only changes the look and thumb travel — speed is the same at every size.'],
      ['Sound', 'Music and sound effects switch on and off separately. Saved on this device.'],
    ],
  },
];

export function HowToPlay({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`grid gap-x-10 gap-y-7 ${compact ? '' : 'md:grid-cols-2 lg:grid-cols-3'}`} data-testid="how-to-play">
      {SECTIONS.map((sec) => (
        <section key={sec.title} aria-label={sec.title}>
          <h3 className="mb-2 font-mono text-xs font-bold tracking-[0.16em] text-accent uppercase">{sec.title}</h3>
          <dl className="space-y-2.5">
            {sec.items.map(([term, text]) => (
              <div key={term}>
                <dt className="text-sm font-bold">{term}</dt>
                <dd className="text-sm leading-relaxed text-muted">{text}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
