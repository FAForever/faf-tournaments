# FAF Tournaments

Self-hosted tournament manager for the FAF (Supreme Commander: Forged Alliance Forever) community.

Zero runtime dependencies: plain Node.js (built-in `http` only), JSON file storage, no build step, no `npm install` in production. The container clones the repo and runs `server.js` directly.

---

## Features

### Formats
- Team brackets 1v1 to 6v6, or FFA (solo, or teams).
- Single elimination, double elimination (with an optional "upper-bracket finalist starts the grand final 1-0 up"), Swiss, or FFA.
- FFA modes: points over rounds (placement points per lobby, optional cut after each round, optional final lobby between the top X) or knockout (top 1-4 advance per lobby).
- Swiss: Bo1/Bo3 rounds, optional final between the top 2, optional fast pairing (the rounds stay, but a team's next round starts as soon as another team that has finished the same round is free for it, one it has not played, without waiting for the rest of the round (decision 89); a match is only made when it leaves every round after it possible without a rematch (decision 88), otherwise they wait for the teams still playing. In an odd field every round has a bye, to the lowest score that has not had one. Every team ends with the same number of rounds; some finish sooner, some wait). A repeat the earlier fast pairing made that nobody has started yet (no veto step, no game, no score) is taken back by itself, on the next result or the next time the tournament is opened, and logged.
- **A Swiss round never repeats a matchup that can be avoided** (decision 80): every team plays the next team down the table it has not met yet, and the bye goes to the lowest team that has not had one - looking ahead, so the end of the table is never left with two teams who have already met when a round without a rematch exists (the bye moves up to the next team without one if that is what it takes). Whenever the old walk down the table found a round without a rematch, the draw is the same as before. Only when no such round exists at all are rematches allowed, as few as possible.
- **No rematch while the field allows one** (decision 88, `lib/swiss` `roundsStayFresh` / `gamesStayFresh`): "There should never be a rematch unless round count exceeds team count. So if i have 8 teams and make it 7 rounds, there should be NO rematches." A round without a rematch was not enough: it could leave the last rounds nobody new to play (6 teams and 5 rounds ended in a rematch about one stage in eight, 8 teams and 7 rounds one in fourteen), and fast pairing cornered itself in about every second stage of 3 to 5 rounds. The draw now takes the first round down the table after which every remaining round can still be drawn without a rematch (each round pairs everyone, in an odd field with one bye, to a team that has not had one), and fast pairing pairs two teams only when every game still to come can be played without one (with the fewest byes: none in an even field). So up to n - 1 rounds with an even field and n with an odd one (a bye each), nobody meets anyone twice; with more rounds than that, the rematches all come in the rounds beyond it. A stage that was played before without a rematch (or a bye too many) is paired exactly as before. The organizer's "Draw without rematches" for the latest round looks ahead too; matchups set by hand are taken as they are. Record cuts are unchanged: they pair inside a record only, which a small field can run out of (the start warns about it).
- **A bye every round to the lowest score, never two to one team** (decision 89, `lib/swiss` `fastPairStep` / `levelsStayFresh`): "One team should NEVER get 2 bye." "Bye should also in fast-pairing go to lowest score team." And fast pairing "should still have rounds, but it just means the next round starts as soon as 2 viable teams are available ... At the end of the tourney every team should have the same game amount, even with fast pairing. Some simply end faster or have to wait." Fast pairing used to pair a waiting team with one already a round ahead (more than half of all matches of a 9-team stage), and in an odd field the odd team waited instead of having a bye, with one extra bye at the very end to whoever was left over (9 teams, 4 rounds: a team in the top 2 about one stage in seven). Now a team's next match is always against a team that has finished the same round, and every round of an odd field has a bye: to the team with the lowest score that has not had one, as soon as that is sure. A team that may still turn out the lowest waits until it is clear, and no match is made that would leave the bye impossible for a team that may still be the lowest. As round by round (decision 80), when the lowest's bye would force a rematch the next lowest has it; with fast pairing that can happen in a late round, because a round's first matches are made before its last results are in. Nobody gets a second bye: the start refuses more rounds than teams for an odd field or division, round by round and fast ("With 9 teams the Swiss can play at most 9 rounds: every round has a bye, and nobody gets a second one."), and the start dialog says so beforehand; with record cuts the bye goes up the table to the lowest record with a team that has had none when every team at the bottom has had one, and only when every team still playing has had one does a team get a second (the only way to settle them in that round). Round by round is paired exactly as before. Double elimination brackets are unchanged: a team with a bye in the first winners round can still get one in the losers bracket.
- **Picks and bans on the Rounds tab** (decision 90): "in the rounds tab it doesnt say that map vetoes still need to be done, which is confusing. In the matches and veto tab it does show". A match in a list of rounds (a Swiss round, its deciders, its final) whose map veto is still under way, or whose faction choices are still owed, has the Matches tab's "Picks & bans" chip next to the teams; a click opens the veto, as the link on a bracket box does, so the captain on turn can ban or pick from there. Played matches and Recent results have none.
- **A chat message shown twice** (decision 91): "Sometimes when writing in chat your own message appears twice. You can refresh the page and then its gone". A chat panel asks for new messages after sending, every 3.5 s, and when a hidden browser tab comes back; when two of those were in flight at once, both brought the new message and both added it (with the browser tab coming back a few times, six copies). A panel now adds only messages it does not have yet (by id), and asks from a millisecond before its newest message, so one posted in that same millisecond is not skipped.
- **Show players on the Standings tab** (decision 92): "In the standings when you have show players selected at the top, it does not show players, still only teamnames". Every standings table (the Swiss table, with divisions each division's, the playoff and elimination places, free-for-all points) now prints a team's players while **Show players** is on, as the bracket and the Matches tab do, with the team name on hover; so do the lists of each round's matches on the Rounds tab (the bye row, deciders, a Swiss final, free-for-all lobbies), the Overview's Recent results and the Predictions tab. Still by team name: the champion banner, the schedule, the report dialog and chat names.
- **Teams level on record for a place in the final play deciders for it** (decision 80) instead of being picked by the tiebreak. With a final after the Swiss, the teams on the same record as the second place play Bo-round-length deciders (bracket `dc`) for the place(s) left, and the final is drawn once they are settled: two for one place play one decider; three for both places: the best two play, the winner is through and the loser plays the third for the other place, so nobody reaches the final without a win; any other number a knockout among them (two halves for two places). The table's own order (game difference, then seed, or the beaten tiebreak) only decides who meets whom and who waits a round; four of them are paired without a rematch when there is a way. The deciders sit under the final and above the rounds on the Rounds tab, with a sentence saying who is level and how it is settled, and in a Deciders column at the end of the overview grid; Standings and the log say it too, and the final to predict opens once they are played. They play the last round's map pool (or fixed maps) unless the deciders get their own. A Swiss result can be corrected until a decider (or the final) has started, and a decider until the next decider or the final has started; whatever was drawn from the old result and has not started is drawn again. A final drawn before this existed stays as it was drawn, and a Swiss without a final (the top of the table wins) has no deciders.
- **An organizer can pair the latest Swiss round again** (decision 81): on the Rounds tab (with divisions on that division's tab), "Change matchups" on the latest round, or "Change round N matchups" under the overview and in the round when it has a rematch. The teams of its matches nobody has started yet (no result, live score, game, score waiting for confirmation, map or faction choice) and its bye are paired again by hand, or by "Draw without rematches" (the draw down the table going into the round); started matches stay as they are. Never two teams who have already played each other, and never a second bye while a team in it has not had one: the editor says so as you choose, and the server refuses it. Every rematch is marked red on the page (REMATCH in the round lists), the latest round's is said under the overview and in the round, and a round the draw could only make with one (no round without one exists for those teams, e.g. 4 teams playing 4 rounds) says so in the log. Not with fast pairing; round 1 has its own editor.
- **A qualifying bracket, then playoffs** (decision 84, `plan.stage2` on single or double elimination): "Playoffs for the last few" on the hosting form and Admin -> Format. The bracket is played as a qualifying bracket (matches `qw` / `ql`, so their map pools, lengths and dates are their own) until the last 2, 4, 8 or 16 are left: single elimination until that many are left, double elimination until half of them are still unbeaten and the other half on one loss. They then start again at 0 losses in a single or double elimination playoff bracket on the same page (`t.stage2` with `elim: 1`, the usual `wb` / `lb` / `gf` / `3p` matches), seeded the unbeaten first, each group by seed, and built the moment the qualifying bracket's last match is reported. The playoffs have their own lengths: rounds (in double elimination the upper bracket), lower bracket, final or grand final, and a 3rd place match in single elimination. Before the start the Bracket tab previews the qualifying bracket cut short and a Playoffs box with each playoff round's length and map pool (pools can be assigned before the playoffs exist); once they exist the playoffs sit on top and the qualifying bracket under them. Standings put everyone out in the qualifying bracket below every playoff place ("Out in the qualifying bracket, losers round 2"); predictions have a qualifying stage and a playoffs stage; a result of the qualifying bracket's last matches can be corrected while no playoff match has started, and the playoffs are set up again if it changed who went through or how they are seeded. Not with ending early, nor with divisions. For hybrid's pro league: "double/single elim bracket going down to top 4 ... and then a top 4 se/de bracket played on 1 day".
- Swiss **number of rounds**: Automatic (enough rounds to find a winner: 2 for 4 teams, 3 for up to 8, 4 for up to 16, worked out when the stage starts) or a number from 1 to 15, chosen on the hosting form or on Admin tab -> Format at any time before the start. A planned number shows its rounds in the Rounds tab's preview and in the map pool assignment while signups are still open, so every round's map pool can be set up in advance. The start dialog takes it as its default and can still change it, and warns when the field is too small for it: N teams can only play N - 1 rounds (N with an odd field, a bye each) without someone meeting the same opponent twice. With record cuts the count is derived instead (below).
- Swiss **record cuts** (optional): instead of a fixed number of rounds, teams leave the stage the moment they reach a win or loss threshold - "3 wins advance, 3 losses eliminated", the format used by the FAF Invitational and LotS. The round count is then derived, not chosen: the longest anyone can play is (wins - 1) + (losses - 1) + 1, so 3/3 is five rounds. Pairing stays inside a score group, never repeats a matchup, and floats the odd player down a group the way Swiss always has. Measured behaviour: 16 teams at 3/3 never needs a repeat and always advances exactly 8. Below 2^(cut+1) teams the draw can run out of fresh opponents, and the organizer is warned at start rather than blocked.
- **The draw inside a score group is random**, not a fixed order. It is seeded from a draw seed
  stored on the tournament, so it is unpredictable in advance but reproducible afterwards - an
  organizer can always show that a round was drawn the way the record says. Byes are drawn at
  random too, among those who have not had one.
- **The draw depends on wins, losses and the seed, and nothing else.** Score groups are keyed on the
  win-loss record alone, and the shuffle inside a group starts from seed order - it used to start
  from the standings order, which is sorted by game difference, so a changed score could move the
  draw even though nobody's record changed. Measured over 4000 draws, like-with-like pairings come
  out at exactly the uniform rate. Game difference decides only which player floats down from an
  odd group, never who plays whom inside one.
- **Each Swiss match shows its score group** (`2-1`, `1-2`, or `2-1 vs 1-2` for a floated pairing),
  and each round is listed best group first. It is the record the players brought *into* that round,
  not their current one - once round 4 is played everyone in it is 2-2.
- **A Swiss overview on the Rounds tab** (Bracket once the playoffs exist), laid out like the
  spreadsheet organizers used to keep: a column per round, its matches grouped by the record the teams
  brought into it (best on top; a pairing across two records, `2-1 vs 1-2`, is its own group between
  the two, with a dashed edge), byes, and each winner in green. With record cuts the teams that reach
  one leave into **Qualified** and **Eliminated** boxes beside the round they would have played next
  (at 3/3 the 3-0s and 0-3s beside round 4, the 3-1s and 1-3s beside round 5, the 3-2s and 2-3s after
  it); with a set number of rounds the last column holds every team's **final record**, and those who
  went on to the final or the playoffs are green (a Swiss with neither shows its champion's trophy).
  Swiss-only and two-stage events alike: once the playoffs exist it sits under "Swiss stage", below
  them. A match opens its details (click, Enter or Space), a name its team. On a wide screen the panel
  grows past the page column (centred), so a five-round stage fits at once; on a smaller screen or a
  phone the grid scrolls sideways inside its panel. In streamer mode it goes no further than the
  results on screen: it stops at the first round with a hidden result (a later column's groups would
  give it away), and its boxes count only the rounds before that one.
- **Every planned round gets a map-pool slot**, including rounds not yet opened, so the next round's
  pool can be set before it is played. With record cuts the planned count is derived (3/3 is five
  rounds); it used to fall back to log2 of the field and show four.
- **Round 1 can be arranged by hand, before the stage starts.** There are no records to pair on in
  the opening round, so the site draws it; an organizer can set the matchups on the Bracket tab as
  soon as the entrants are locked, or re-draw them at random. They are pinned and applied the
  instant the stage starts, so nobody can lock them by opening a veto first - which is exactly how
  they were lost in a live event when the editor only existed after the start. A pinned plan is
  checked again at the start and dropped (the normal draw takes over) if the field has changed;
  reopening signups clears it. After the start the same editor still works until the first result
  or veto action. Every player appears exactly once, with the leftover taking the bye in an odd field.
- **The deciding round pairs across the two streams.** The last score group is a merge: players
  who *fell* into it from a better record, and players who *climbed* into it from a worse one.
  That round puts the two against each other - "the 2-2 from the upper side plays the 2-2 from
  the lower side". Never at the cost of a rematch: rematch avoidance always wins, and a
  same-stream pairing only ever appears when no clean draw exists at all. Measured over 400
  randomised 16-player runs: 1190 of 1200 deciding-round matches crossed the streams, and every
  one of the other 10 was mathematically forced.
- **Deciding-match length** (optional, with record cuts): a match where a win qualifies someone or a loss knocks them out can be played at a different best-of from the rest. LotS runs Bo1 throughout and Bo3 for those.
- **Two stages in one tournament** (optional): a Swiss stage can cut its qualified field into a single- or double-elimination playoff bracket inside the same tournament - one page, one chat, one set of standings, no second event and no invites to accept. The playoff bracket is seeded from the Swiss standings and appears above the Swiss rounds on the Bracket tab. That tab is called **Rounds** while the Swiss is played and **Bracket** once the playoffs exist (the pick phase or the bracket), and the stage bar follows it.
- **Split double elimination playoffs** (decision 86, `plan.s2Split` / `t.stage2.split`, double elimination playoffs after a Swiss only): "Split" under the playoff settings on the hosting form and Admin -> Format. Like Challonge's "Split participants": the top half of the playoff seeds (by Swiss standing) start in the winners bracket and the bottom half in the losers bracket. It is the usual double elimination bracket of that size without its first winners round (`lib/match` `buildDoubleSplit`): 4 through is 1 v 2 in the winners bracket and 3 v 4 in the losers bracket, then the winners bracket's loser against the winner of 3 v 4, then the grand final; 8 through is 1 v 4 and 2 v 3 in the winners bracket, 5 v 8 and 6 v 7 in the losers bracket. A short field leaves byes at the bottom. Every winners and losers round is played at the playoff length, the grand final at its own. It needs 4 or more through, and the seeds do not choose their opponents (refused with the opponent pick; the Playoffs panel offers only the order within a record). The playoffs may now take everyone (the teams through equal to the field): the Swiss then only seeds them, like Skrat's 4 of 4. The bracket header says who started where.
- **Playoffs for every division** (decision 87): a Swiss with divisions can have playoffs after it, and every division plays its own (Skrat: "For each division, there will first be a Swiss group stage. And then a double elimination with "Split Participants""). The settings are the tournament's (how many go through from every division, single or double elimination, the split, the lengths); what happens is each division's own: its top N, seeded from its own table, built the moment its own Swiss is over while the other division may still be playing, its own redo and corrections (`t.stage2.divs[d]` holds `built`, `field`, `redraws`; `lib/swiss` gives a division's view of `stage2` that reads and writes them). The division's tab is its rounds until its playoffs exist, then its bracket: its playoffs on top, then its Swiss stage. The tournament ends when every division's playoffs are over, its champion the top division's. Nobody picks an opponent with divisions (the forms turn the pick off and lock it; create, Format, the start and the Playoffs panel refuse it), there is no 3rd place match (as with a division's bracket), and the start refuses playoffs that take more teams than a division has. The Playoffs panel says where each division stands and has a redo per division; the order within a record is for every division, so it redoes every division whose playoffs are made, and is set for good once one has started. A Swiss result can be corrected while its own division's playoffs have not started, and only that division's playoffs follow it. Standings have a playoff table and a Swiss table per division, Predictions a playoffs stage per division, and a qualification drawing from it takes each division's playoff places, then the rest of its table, the top division first.
- **Swiss standings rank wins, then fewer losses**, then game difference, then seed. Every qualifier
  has the same number of wins, so the losses term is what puts a 3-0 above a 3-1 above a 3-2. It
  used to go straight to game difference, and with Bo3 deciders a 3-2 who won three deciders 2-0
  (+4) out-ranked a 3-0 who won one 2-1 (+3) - and took the better playoff seed with it.
- **The tiebreak between equal records is a per-tournament choice**: game difference (the default,
  and what every existing tournament keeps), or the **sum of the Swiss scores of the opponents a
  player beat, then random** - the Invitational's rule ("highest sum of total score of the
  opponents you beat - if its equal then just random order"). A player's number is the current
  wins of everyone they beat; a bye beats nobody. The coin flip is seeded from the tournament's
  draw seed, so it cannot be predicted and always comes out the same. With a playoff stage it
  decides who goes through, the playoff seeds, and so who picks and in what order: with "the top
  half pick", the two 3-0s pick first and then the two best 3-1s by this number. Set it on the
  Format panel, or on the Playoffs panel while the Swiss runs (once the playoffs exist, changing it
  means redoing them). With it on, the standings show a **Beaten opp.** column so the order can be
  checked. The standings table takes its order from the server, so the page can never disagree
  with the seeds.
- **Correcting a Swiss result after the playoffs are set up** makes them again from the corrected
  standings, if the correction changed who went through, their order or their records (a score
  typo that changes none of that leaves them alone). Once a playoff match has started the Swiss
  results are locked, the same rule as a Swiss round with later rounds played on top of it. A
  correction the site refuses (a 3 in a Bo3, say) now changes nothing at all; it used to leave the
  match reopened.
- **3rd place match** (optional, single elimination and single-elimination playoffs): the two beaten
  semi-finalists play for 3rd, so the standings have a clear 3rd and 4th instead of two shared 3rds.
  It is shown under the final, in the final's column, and is as long as the semi-finals unless its
  own length is set there. With no map pool of its own it plays the semi-finals' pool. Choose it on
  the hosting window, the Format panel or the start dialog - or switch it on or off while the event
  runs: from the Bracket tab (above the bracket, or above the playoffs) or the Playoffs panel on the
  Admin tab. That works after the playoffs are locked and even after the semi-finals are played
  (their losers are brought back for it); it only stops being switchable once it has started
  itself. A final won before it is played crowns the champion, but the tournament finishes when
  the 3rd place match does. A two-stage event's Standings tab shows the playoff placings above the
  Swiss table. Not offered for double elimination (the losers bracket decides 3rd there), with
  divisions, or with fewer than four players.
- **Per-match best-of**: an organizer can retune one specific match from its Details popup, as long as it has not started. This is the escape hatch for a single series on the day; the per-round control below is still the bulk tool.
- Best-of per round: set presets at creation, or turn on **per-round Bo** to give every winners/losers/grand-final round its own best-of. Per-round Bo is editable on the Bracket tab both before generation (on the preview) and after (on the live bracket, affecting only rounds whose matches haven't started). The format summary collapses equal consecutive rounds, e.g. "WB R1-2 Bo3 - WB R3 Bo5 - LB R1-2 Bo1 - GF Bo5".
- First-round byes are not drawn. A seed with a bye appears directly in its round-2 match, which keeps large brackets compact. The losers bracket hides the phantom matches that byes would create, matching exactly what the engine generates.
- Optional max teams/entrants cap and optional minimum-teams target.

### Identity and access (FAF login)
- FAF OAuth login (OpenID Connect via Ory Hydra). It stays dormant until the three `FAF_*` environment variables are set; without them the site runs the legacy name-only flow unchanged, so any build is safe to deploy at any time.
- With FAF login on, actions are gated by FAF identity: players carry their FAF account, captains act by their FAF identity (no per-captain links), and the player's rating is pulled from FAF automatically at signup (see Ratings).
- Hosting approval: when FAF login is on, creating a tournament requires per-account approval by a site admin (Requests tab) or a directorship. When it is off, anyone can create, as before.

### Ratings
- A tournament's rating type (global, 1v1, 2v2, 3v3, 4v4, ranked-change, or none) is set at creation.
- For a rated tournament with FAF login on, the player's rating is fetched from FAF automatically at signup - the player never types it. An optional rating date pulls each player's rating as of that date rather than "now"; the date is editable on the Admin tab and shown to players.
- Only an unrated tournament (`none`) asks players to enter a rating manually. This applies to normal signups and to late signups via the late-signup link.

### Teams and seeding
- Places are **first come, first served**: a team claims its slot when it *fills up*, not when it was created and not by rating. Rating only decides seeding. Beyond the cap, teams queue on a waiting list in the order they completed. The Teams tab and the actual start use one shared rule, so the list can never show something different from what starting does.
- **Checking in never changes the queue.** A waiting team can check in and keeps its place; checking in is a confirmation that you are there, not a way to jump ahead. Check-in is applied only when the tournament is launched: if a check-in deadline was set, teams that never checked in drop out at that point and the queue closes up behind them, so waiting teams take the freed slots in signup order. If that would leave fewer than two teams the requirement is ignored, so a mis-set deadline cannot wipe out a tournament.
- An organizer can **swap a waiting team in** for one that is currently entering. The two exchange places and everyone else keeps theirs; swapping them back undoes it. It records an override rather than rewriting creation times, so history stays honest.
- **Premade teams** and **captain draft** are the two team modes. "Premade teams" uses a create-team / request-to-join / invite system: players sign up solo, then either create a team (becoming captain) or join one. Captains (and organizers) can invite pool players directly, and teamless players can request to join a team; the captain approves or declines. Only full teams enter the bracket; incomplete teams become reserves.
- A captain can **hand the captaincy to another member** of their team, and organizers can set it for any team, so a team never has to disband just to change who leads it. It is a real transfer, not a label: invites, approvals, map and faction vetoes, score reporting and the captains chat room all read `team.captainId`, so they follow immediately. Once the bracket has started only an organizer can change it.
- Captain draft with pick order (bottom-to-top every round, or snake) and a live pick-order display.
- **How captains are chosen** is an option in the Captains & draft panel: the organizer marks them by hand (the default), the organizer sets a number and the highest-rated N players become captains automatically, or the players vote for them (see Captains by vote below). The number is editable right up until the draft starts, and the automatic list is worked out at that moment, so late signups, withdrawals and rating corrections are all reflected. Players still awaiting approval in request-mode signups are never picked. A live preview shows exactly who would be captain. A captain can undo their own most recent pick until the next captain picks; the organizer can undo the last pick at any time.
- **A captains draft has one tab for its players and its draft.** It is called Players during signups (everything the Players tab had, with the organizer's Captains & draft panel first), Draft while the captains are chosen and the picks are made, and Teams after. What is happening comes first (the vote, whose pick it is, the pick order), then the teams, then the list: the player pool while picking, the substitutes after the draft, switchable to every player with every organizer button of the old Players tab (Remove, Ban, Edit, ratings, late check-in). The switch is remembered per browser. While the captains are voted for, or another division drafts, a button shows every player. With divisions there is one tab per division once the draft starts (King draft and Prince draft, later King teams and Prince teams), each showing its own division only; a division whose turn has not come says when it starts and how its captains are chosen, and the organizer can still change that there. Old links to the Players tab open this tab.
- **Captains by vote** (needs FAF login). The organizer sets how many captains, who votes (the top N by rating, or everyone), who can be voted for (the top N by rating, set separately), the minutes per captain (5 by default), whether the votes are shown live (off by default) and whether the draft starts by itself when the vote is over (on by default). Before the start any candidate can be replaced by a player chosen by hand. A hand pick who withdraws is replaced by the next by rating; one who has not checked in stops the start, and the message says who.
  - One round per captain, in seed order: everyone votes for the seed 1 captain, the round ends when its time is up, its result is shown and the round for seed 2 starts. Each voter has one vote per round, may vote for themselves, and can change or take back the vote until the time is up; nothing locks earlier, even when everyone has voted. The most votes wins; a tie goes to the higher rating, then the earlier signup; if nobody votes, the highest rated candidate. One candidate left for a seat gets it without a round; with none left, the highest rated player left does. Seeds follow the vote: captain 1 is seed 1.
  - Secret (live off): nobody sees a vote but their own, organizers included; after each round only the counts are shown, and only the counts are kept. Live: everyone sees who votes for whom, during the round and after it.
  - The rounds run on the server's clock: a vote nobody is watching still ends on time, and a restart loses nothing. The page counts down on the server's clock too; the server sends it with each update only while a round runs, so otherwise an unchanged poll stays an empty 304 (see Bandwidth). The organizer can pause (the clock and the voting stop), resume, add 1 or 5 minutes, end the round now (the votes so far decide it) or cancel. A vote or a control meant for a round that has just ended is refused, never applied to the next round.
  - **Cancel** discards every round so far. The first division goes back to signups with its settings kept (the check-in is applied again at the next start); a later division waits for the organizer, who chooses how its captains are picked.
  - With the automatic draft start off, the vote ends with the captains listed: the organizer can replace one who does not want to captain, choosing the player by hand, then starts the draft.
  - Removing a player during the vote drops their vote and the votes for them; an elected captain who is removed frees their seat, which is voted again (straight away if the vote was already over). If nobody is left for a seat, the vote stops instead of hanging: signups reopen (first division) or the division waits for the organizer.
  - The check-in is applied when the vote starts, as when a draft starts: who has not checked in neither votes nor can be voted for. Players without a FAF account cannot vote.
  - With divisions, a later division can vote too. Only the players nobody has drafted vote and can be voted for, so nobody from the King bracket votes for the Prince captains. Its vote starts by itself when the division above has finished drafting, or, with that switch off, when the organizer starts it (who can replace candidates first). If it cannot start (too few players left), the log says why and the division waits for the organizer. Undoing the last pick of the division above stops the vote and reopens that draft.
  - The banner at the top of the tournament and the pending bar remind each voter who has not voted in the current round.
- Solo brackets: every signup is an entrant, unless a check-in deadline is set (see Check-in below).
- Seeding by rating or random, with a manual seed override before the bracket starts (reorder, nudge, randomize, reset to rating, or **order by invite** - the order the invites went out, with anyone never invited keeping their order after them). The override works on every bracket type, Swiss included, and on a solo field it sits on the **Players tab** as well as the Admin tab. It is open between locking the entrants and starting. On a Swiss a seed only sets the round-1 draw and the last standings tiebreak, and the panel says so. During team formation, the Teams tab lists teams by combined rating and shows each team's projected seed (its rank by rating) until real seeds are locked.
- **Divisions (King / Prince ...)**: a team event (single or double elimination, or a Swiss) can be split into 2-4 divisions, each with its own bracket on its own tab, its own champion and its own placings. The default names are King, Prince, Duke and Baron; rename them on the hosting window or the Format panel. The tournament's champion (and its Hall of Fame win) is the top division's, and the tournament finishes when every division has its champion.
  - With **premade teams or a solo field**, the teams are split by combined rating when signups close - evenly, or "the N best in King" with two divisions - and can be moved between divisions until the start.
  - With a **captain draft**, the divisions are drafted one after the other. The King captains draft first and everyone they pick plays in the King bracket; the players nobody picked are then drafted into the Prince bracket by its own captains, and so on down. How each later division's captains are chosen is set in the Captains & draft panel before the draft (and on that division's own tab until its turn): the N highest rated of the players left (that draft then starts by itself the moment the one above ends), by hand at that point (the draft waits for the organizer), or a vote of the players left (see Captains by vote). The organizer can undo back across the boundary into the division above. A captains draft that has already finished without divisions can still get them: choosing 2 or more divisions (Admin -> Format, the bracket type stays as it is) keeps the drafted teams as the King bracket, and the players left are drafted into the Prince bracket once the organizer has chosen its captains on the Prince draft tab. Until that draft starts, choosing one bracket again puts everything back as the draft finished.
  - Seeds are unique across the field until the start, then run from 1 in each division. Round lengths are set once, for the biggest division; a smaller one plays them counted back from the final (its final is the final's length, its semi-finals the semi-finals'), and takes its map pools the same way.
  - Not available together with an early stop at a survivor count.
  - **A Swiss with divisions** (decision 77): every division plays its own Swiss with the same settings (rounds, match lengths, record cuts, fast pairing, tiebreak), on its own tab: King rounds, Prince rounds. Each tab has that division's overview grid, rounds and final; round 1 is drawn by the division's own seeds (it cannot be set by hand with divisions), later rounds by its own table, and a division moves on by itself, whatever the other one is doing. With a final, each division plays its own between the top 2 of its table; without one, the top of its table is its champion once its Swiss is decided. The number of rounds is worked out for the biggest division when it is automatic. Standings show a table per division, Predictions a records list per division and a final per division (each opening when that final is drawn), and a qualification drawing from it takes the King table first, each division's champion at the top. With playoffs after the Swiss every division plays its own (decision 87, see above).
- Free agents (players not yet on a team) get their own prominent panel with a card per player, sortable by rating, name or newest, showing the pool's average rating and invite/assign actions.
- Withdrawing or removing a player detaches them cleanly from any team (captain reassigns to the next member; emptied teams are removed during signup), so teams never keep a "ghost" slot.

### Check-in (the ready check)
- With a **check-in deadline** set (host form, or Admin tab → Signups), players confirm on the day of the event that they are there, and no-shows stay out of the bracket or the draft.
- **1v1 and solo FFA**: each player checks in on the Players tab, or with the button in the banner at the top of the tournament page; an organizer can check anyone in or out (Players tab). When the organizer locks the entrants, only the players who checked in enter. The others are left out of the bracket and wait on the **standby list**, so one who turns up late can still come in as a replacement. Before locking, the Teams tab says who would be left out and the organizer confirms with their names; the tournament log names them too. The Players tab shows who has checked in, with a count.
- **Captains drafts**: each player checks in the same way (Players tab, or the banner). When the organizer starts the draft, the players who have not checked in are left out of it: nobody can make them captain or pick them, and they end up on the substitutes list, marked "did not check in". With captains chosen by rating, they are the N highest rated of the players who checked in; a captain marked by hand who has not checked in stops the start, and the message names them. Before starting, the Captains & draft panel says who would be left out and shows who has checked in next to each name, and the organizer confirms with their names; the tournament log names them too. One who turns up while the draft runs can still be checked in by an organizer (All players on the Draft tab, or next to their name under the player pool), which puts them in the pool for the picks still to come. With divisions, the check-in is applied once, when the top division's draft starts. Reopening signups clears it, so it is applied again at the next start.
- **Premade teams**: any member of a full team checks it in (Teams tab, or the banner); see Teams and seeding above for what happens at launch.
- Check-in opens at midnight UTC on the event date, or straight away without a date. The reminders - the banner on the tournament page and the bar at the top of every page - start then, not days before the button would let anyone check in, and stop at the deadline. A check-in after the deadline still counts until the organizer locks the entrants or starts the draft.
- If fewer than two have checked in, the requirement is ignored, so a mis-set deadline can never wipe out a tournament.
- Server: `POST /api/t/<id>/checkin_player {value, playerId (organizers)}` sets `player.checkedIn`; `lib/teams.js formTeamsGrouped` applies it when the entrants are locked and puts the rest in `t.subs`. For a draft, `start_draft` applies it (`draftNoShows`) and marks the players it leaves out `player.noShow`; the pool, the picks and the later divisions skip them (`draftable`), and an organizer's `checkin_player` during the draft clears the mark.

### Team rename
- Organizers and site admins can rename any team, any time, as often as needed.
- In a team game (more than one player per team), a captain gets a single one-time rename of their own team. Solo tournaments have no captain rename. Duplicate names are rejected.

### Maps, pools, and vetoes
- A per-tournament map database with preview images, descriptions, and publish/hide. On the Maps tab, pools are listed first, then an "All maps" grid. A map card shows "Played in [rounds]" only for direct round assignments, and "In pool: [name]" for pool membership.
- **Map names open the map.** In a round's map pool on the Bracket tab (the maps set for each game, or a short pool's list) and in the score popups, a map name with a picture, spawns or a description is underlined with dots; a click shows the map with its description. A secret map still hidden is not a link.
- **Structured spawn info.** Each map optionally carries spawns for team 1 and team 2, closed spawns, closed spawn mexes (all picked as 1-16 toggles) and a map size. These render as labelled lines above the free-text description everywhere the map appears. A field left empty is omitted entirely rather than printed as "none", so unused options add no clutter. Anything the fields don't cover (reclaim, author, notes) still goes in the description.
- Pools can be **published on a schedule**: set a UTC date and time and the pool reveals itself, publishing every map inside it. As with tournament scheduled publishing there is no background timer - the sweep runs whenever the tournament is read. Publishing or hiding a pool by hand clears any pending schedule.
- Named map pools, each with its own best-of and its own ban/pick order. The edit-pool dialog shows a live map count and the number of ban/pick steps required. A pool's sequence length is tied to its size so that exactly one map is left as the decider, which means one order cannot serve pools of different sizes even at the same best-of.
- Publishing a pool also publishes every hidden map inside it (a published pool is shown to players, so its maps must be visible too).
- Pools can be assigned to whole rounds or to specific matches, including before the bracket is generated. The projected round count mirrors the real selection rule - only **full** teams enter, capped at max teams - so half-built teams and overflow signups never invent a round that cannot exist. A round with no pool assigned falls back to the first pool and is labelled "(default)"; deleting a pool clears its assignments and now names the affected rounds in the log. Reassigning a pool re-initialises the veto on affected ready matches, so a fixed pool takes effect immediately.
- **Choose, then confirm with a separate button.** On your turn the place to act is a panel right under the step, in the colour of the action (red for a ban, green for a pick): "Your turn: BAN a map" or "PICK the map for game 1", what that does ("A banned map is out of the pool.", "The map you pick is played in game 1."), and every map says "✕ Ban" or "✓ Pick". A click only marks a map. The button under the maps then names exactly what will happen - "✕ Ban Floralis", "✓ Pick Floralis for game 1", with "(for <player>)" when an organizer acts for someone - and only that button sends it. A second click on the map does nothing, so a double click can never ban or pick by itself: the old confirm was a second click on the same spot, which is how players picked a map they meant to ban and the other way round. Clicking another map moves the mark; Cancel, Escape or a click elsewhere clears it; a mark belongs to one step and is never carried over to the next. Inline rather than a dialog, since a popup on every step of a long sequence would be worse than the misclick it prevents. The confirm line keeps its height, so nothing moves under the pointer when a map is marked, and on a phone the confirm button stays at the bottom of the screen while a map is marked (it sat under all eleven maps). A pending mark survives the background refresh.
- Faction bans and picks work the same way: the faction column turns red or green with "BAN a faction for game 1" / "PICK a faction for game 1, your 1st choice of 2", and the button reads "✕ Ban Cybran" / "✓ Pick Cybran as your 1st choice". The old prompt replaced the word BAN with "Click Cybran again to confirm (or pick another)" at the very moment of confirming. What you already chose is said in words - "You banned ✕ UEF" (your opponent cannot play it; it used to be a struck-through chip that read as "not available to you") and "Your picks 1. Cybran".
- Whether it is a **BAN or a PICK** is also shown as a colour-coded badge in the step header, with a matching bar down its side.
- **A veto in a popup is live.** The veto popup on the bracket and the match details used to be drawn once: after a choice made in the popup it kept showing the old step with every button disabled, and the opponent's moves never appeared. Both redraw from the latest data after every action and every 4-second poll (the poll used to pause while any popup was open; it now runs while a veto is open in one).
- Optional per-match veto engine: the two sides (Team A acts first) alternate bans and picks per the pool's order. A veto runs only when the assigned pool's best-of matches the match's best-of and both teams are known. A/B sides are decided per match by the team's **combined rating** - the same number the Teams tab shows - via random / lower-rated-is-A / lower-rated-is-B / manual. When there is nothing to compare (unrated tournament, or an exact tie) it falls back to seed order, and that fallback respects the chosen mode rather than always giving the first step to the better seed. "All upfront" completes the whole ban/pick before game 1; "continuous" reveals steps as games are played. Vetoes can be enabled or disabled mid-bracket.
- A veto is closed automatically when its match gets a result. A match settled mid-veto (a forfeit, or an organizer correction) leaves a veto that can never be acted on again, so it is marked **CLOSED** and moved out of the in-progress list rather than sitting there forever. Undoing the result reopens it.
- Every veto shows a numbered **ban / pick order** log - which team banned or picked which map, in the order it happened, ending with the decider. It is shown both while the veto is running and after it completes.
- Maps are referenced by id everywhere and resolved to names at display time, so renaming a map updates it everywhere and deleting one cascades cleanly.
- **Map previews open on top.** Clicking a map inside a popup (the veto popup, the match details) shows its details on top of that popup, and Close, Escape or a click beside it goes back to it - the next map is one click away instead of reopening everything. Clicking the picture shows it as large as the window allows, **on the page** (it used to open a new browser tab with nothing else on it); a click, its close button or Escape goes back. Popups can stack for this (`modal(..., { stack })`, `closeTopModal()`).
- **Secret maps.** A map can be marked secret: it stays in the pool and can be banned or picked, but players see it as **"Hidden Map N"** with a blank tile until it is going to be played - picked for a game, left as the decider, pinned to a round, or in a result. From then on it is named everywhere. This is separate from publish/hide (a hidden map is not shown at all; a secret one is shown without its identity). The name, picture, description and spec are withheld **by the server**, so they never reach the browser. Revealing a secret map when it is *banned* is an option on the veto settings, off by default. Casters see it as players do; organizers see the real name with a badge saying which Hidden Map number players know it by, and with **View as player** on they see it as players do. Secrecy is kept when maps are imported into another tournament.

### The Admin tab
- An organizer's settings are split into four sub-tabs:
  - **Info** - what players read: share links, who approved publishing (once published with FAF login on), the name and schedule (date, days, start time per day), game setup (briefing, lobby options, mods), rewards, sponsors, livestreams, attached images, the series, the category (site admins only), and Archive / Abandon at the bottom.
  - **Format** - how it is played: the format and seeding before the start, the playoffs and the early end while it runs, score reporting, map and faction vetoes, organizer notes.
  - **Signups** - who can enter and when: open, request only or invite only; whether players must give their Discord name; when signups open and close; the check-in deadline; min and max teams; rating requirements and which rating counts; qualifiers.
  - **People** - organizers, casters, bans, chat mutes, and the FAF rename check.
- Each sub-tab starts with **Jump to** links to its panels, and on a desktop the sub-tab bar stays at the top of the window while you scroll. Switching only hides the other sub-tabs, so a half-typed field on one is still there when you come back.
- The open sub-tab is remembered for the tournament and is part of the address (`?tab=admin&sub=signups`), so a reload or a shared link opens the same place. Links elsewhere that point at an Admin setting open the right sub-tab and flash the spot - the draft banner's start-time warning, for example. A red **!** on Info marks a multi-day draft whose start-time question is still unanswered.
- The tab keeps your place: the 4-second refresh and every save used to redraw it from the top, which meant losing your spot whenever someone signed up.
- Signup mode and score reporting are saved through `edit_info`. Both used to sit on the Format panel, whose save goes to `edit_format`, which never stored either.
- **Discord name required** (decision 82, `requireDiscord`, off by default): on the hosting form and Admin -> Signups. With it on, nobody signs up without a Discord username (two characters or more) on their FAF account: the signup form and the late-signup link ask for it, say it is required and will not send without it, and the server refuses a signup without one (every way in: open, request, invite, the late link, an organizer signing up as a player; adding a player by hand is the organizer's own call and is not held to it). It is saved to the account, so it is given once for every tournament. While the player is in such a tournament (not finished, archived or abandoned) it can be changed but not removed. Players who signed up before it was turned on stay in; the player list marks them "no Discord" for organizers, and their own signup box asks them for it. A proposal says it too.

### Running a tournament
- Running scores (e.g. 1-0 in a Bo3) display live. Everything upcoming lives on the Matches tab; the overview's old "up next" queue was removed as a duplicate of it.
- Captains report their own matches; the organizer can correct results. Whether players may submit scores at all is the **Score reporting** switch (Admin tab → Format), saved as soon as it is ticked and usable mid-event; off, only organizers enter results.
- **Match times: players agree their own** (decision 83, `matchTimes`, off by default, on the hosting form and Admin -> Format -> Match times, saved as soon as it is ticked). For a league played over days or weeks. On a match with both sides known and not started, either side proposes a date and time (`match_time_propose`, `m.timeProp`); the other side accepts it (`match_time_accept`), declines it or proposes another (the proposer can withdraw, `match_time_cancel`); proposing the very time the other side proposed is an agreement. Every step is said in the match chat (times in UTC there) and agreed times go in the log. With **An agreed time needs an organizer's OK** (`timeApproval`) an agreed time waits for `match_time_approve`; turning that off lets the waiting ones stand. Organizers can always set, move or clear any time (`match_time_set`, with an optional reason said in the match chat), also for a match whose sides are not known yet, and the players cannot change a time an organizer set. A proposal, and an agreed time still waiting for an OK, are shown only to the two sides and the organizers. Each round can have dates (`round_window`, from and play by, set on the Schedule tab): players can only pick times inside them, and a match still unplayed after its round's play-by date is late (nothing happens by itself: the organizers decide). A correction that sends a different team into a later match drops a time the old sides agreed there (one an organizer set stays). In a team tournament any member of a team can propose and accept for it.
- Times show in everyone's own time zone (the Display settings one, else the browser's) and are typed in it: under each match on the bracket, in the round lists and the Matches tab (a Time column), in the match details, and under each round's title (its dates). A **Schedule** tab (when match times are on) lists your matches, the times waiting for your OK (organizers), what is coming up by day, what still needs a time and what is past its play-by date, with the round dates for organizers at the bottom. The pending bar and the banner say when the other side proposed a time to you or a match has none yet, and tell organizers how many times wait for their OK and how many matches are late.
- Replay IDs appear as soon as the games they belong to are confirmed, not only once the series ends, so casters can pull a replay while a Bo3 is still being played. Streamer mode still hides them until the result is revealed.
- Replay IDs are FAF replay numbers: the field accepts digits only, and pasting a URL or a messy list keeps just the numbers. In the bracket each one links to `replay.faforever.com` while still displaying only the number.
- Organizer score reporting supports an explicit winner and replay IDs together: you can record a match as, say, 1-1 with one team marked the winner (green) and keep the replay IDs - useful when a series was tied and decided by a forfeit. A pure forfeit (no games played) marks the losing side "FF" and awards the win; either way the correct team advances and the match is tagged FORFEIT.
- A personal **Show players** toggle swaps team names for that team's players in the bracket, the Swiss grid and the lists of each round's matches (byes, deciders, a Swiss final, free-for-all lobbies), the Matches tab, the Vetoes tab (including the ban/pick log and A/B legend), the match-details popup, the Standings tab, the Overview's Recent results and the Predictions tab (the round lists, the standings, Recent results and Predictions since decision 92). In the bracket labels stay on one line and truncate with an ellipsis, and the score is never pushed out of view; the team name shows on hover.
- Clicking a team anywhere in the bracket opens a popup listing its members, ratings, captain, seed, and combined rating.
- **Drag a big bracket with the mouse.** When a bracket (or the Swiss overview) does not fit on the screen, hold the left mouse button on it and move the mouse: it moves with the mouse, sideways inside its box and up and down with the page, and a hand cursor shows where that works. It stops at the first and the last round and at the top and the bottom of the page, so it can never be dragged off screen. A press that barely moves is still a click, and letting go after a drag does not click what is under the mouse. Buttons, links, selects and the scrollbars work as before, a modifier key or another mouse button does not drag, and on a phone a finger swipes it as it always did. Text on a bracket that drags is not selected by dragging any more (a double click still selects a word). The bracket also keeps its sideways place when the page updates (a result coming in, streamer mode switched), where it used to jump back to the first round.
- Player editing at any time.
- **Replacing a player** keeps their slot - team, seed and every result so far - and puts someone else in it: either someone from the standby list, or **anyone on FAF, looked up by FAF name or FAF id**. An outside replacement is verified against FAF, checked against the ban list, refused if they already hold a slot, and taken from the standby list instead of duplicated if they are on it. Their rating comes from the tournament's board; a hand-typed one is accepted only when FAF has none. A team's own name ("Blue Squad") is kept when its captain is replaced; only a name derived from the captain follows. Both names go in the log.
- Standings tab: placements for elimination formats, W/L/game-diff for Swiss, points leaderboard for FFA.

### Matches tab
- Matches you are in are tinted in every section, not only grouped under "My matches", and the details popup lists the series' replay IDs.
- A flat, observer-friendly list of every match: **My matches** (if you are in one), Ongoing & upcoming, Not yet decided, and Concluded. Columns are round, both teams, status, and result (and the time, when players agree their own match times).
- Status follows the pipeline: Waiting -> Picks & bans -> Ready/Live -> Concluded.
- Clicking a match opens details: both rosters with ratings and captain, the score, the winner, and the full ban/pick history, plus a match-chat link.
- Score reporting is offered here on exactly the same terms as on the bracket, so a captain who may submit there may submit here.
- Fully streamer-mode aware: results are masked, teams fed by an unrevealed match stay hidden, and each row (and the popup) has a Reveal/Hide button.
- This is an alternative view. It replaces nothing - the bracket, Vetoes tab and chat are unchanged.

### Statistics
- The numbers separate **individual signups** from **players in teams** (they differ whenever people sign up solo and never find a team), and count **series** separately from **games**. Average rating is shown alongside the signup count rather than as its own statistic.
- When a tournament finishes, a public **Stats** tab appears: entrants/players, teams, matches played, games played, different maps played, vetoes completed, forfeits, average rating, team ratings, highest-rated player, most-played maps, and the longest series.
- Games played counts only games that were actually played: a walkover forfeit (no games) contributes nothing, while a series that was played and then forfeited still counts its real games.
- Map *ban* statistics remain on the organiser-only panel in the Vetoes tab; the public page shows maps played, which is already visible from the bracket.

### Parent / child tournaments (qualification)
- A tournament can draw its field from one or more **qualifiers**. On the parent's Admin tab, add a qualifier and a rule: *top N advance* (any format) or *N+ points advance* (Swiss / FFA).
- When a qualifier finishes, the entrants who meet the rule are **invited automatically** - they are not signed up. Accepting is up to them, and the invite appears in the parent's Invited list tagged with the qualifier it came from. Manual invites and normal signups are unaffected.
- For a team tournament the **team** qualifies and every member is invited; for a solo bracket the player is invited. An entrant with no linked FAF account cannot be invited automatically and is listed so the organizer can chase them.
- Rankings come from the finished tournament: final placement for elimination brackets (ordered by how late a team was knocked out), Swiss standings, or the FFA leaderboard.
- Both sides show it: a qualifier displays "the top N here will be invited to X", and the parent lists where its field comes from and who has qualified.
- Seeding in the parent is by rating as usual, with the normal manual seed override. A link can also reserve a **seed block**: set "seed from" to 13 and the arrivals take seeds 13 and down in the order they qualified, with everyone else shuffling up. This is how LotS puts its four qualifiers at 13-16 without the organizer dragging them there by hand.
- **Ending a qualifier early**: a running tournament can be stopped where it stands from the Admin tab ("End here and lock standings"). No champion is recorded - nobody won it - and the locked standings are what any parent draws from. This is how a qualifier that exists to decide the top 4 stops once the top 4 is decided, instead of playing out a final nobody needs. Survivors outrank everyone who was knocked out, winners-bracket survivors first, so "top 4" from a stopped double elimination means the two who have not lost, then the two on one loss. It is reversible, with a warning if invites have already gone out.
- **Declaring it up front, and stopping automatically**: set a survivor count on the Format panel and the tournament ends *by itself* the moment that many are left. More importantly it is **announced from the moment the bracket is generated** - a banner on the bracket and a cell in Game Setup say "Ends when 4 are left, all 4 qualify, and the remaining matches are not played", with a live countdown of how many eliminations are still to come. Without that the bracket lies: it draws a grand final nobody is ever going to play and gives no hint of it. Once it stops, the matches that were never played are greyed out and read **Not played** rather than Ready. Single or double elimination only, and the count is validated against the field when the bracket starts.
- **Settable at any point, including mid-event.** The Format panel is locked once the bracket starts, but the survivor count is not part of the format - it changes nothing structural, it only declares when to stop. So it also lives in the **End early** panel on the Admin tab, where it can be set, changed or cleared while the tournament is running, and players are told in the tournament chat when it changes. If the number you set is already satisfied, the site says it would end the tournament straight away and asks you to confirm rather than doing it silently. If two results land close enough together to take the count one past the target, the site says so rather than quietly pretending it hit the number.
- The link is stored only on the parent, so the two sides can never disagree. Removing a link keeps invites already sent. Self-links and circular links are rejected.

### Checking your rating before you sign up
- The rating is pulled from FAF automatically, so a player has no way to see their own number or
  know whether it clears the range. **Check my rating for this tournament** sits beside the Sign up
  button and answers exactly that: it fetches the rating using *this* tournament's board and as-of
  date, then says whether they qualify, with the number and the requirement side by side so they
  can see how far off they are.
- **It is purely a check.** It creates no entrant, writes nothing, and signs nobody up. The button
  says so, and the suite asserts it - a check that quietly signed you up would be a trap.
- It reports the same verdict the signup gate would reach, from the same helper, so the two can
  never disagree. Bans, invite exemptions and the rating cap are all reflected.
- It also appears where signups are not yet open and where the tournament is invite-only: those are
  exactly the moments someone is deciding whether it is worth waiting for or asking for an invite.
- The **Rating requirements** box on the Overview carries a "Don't know your rating? Click here"
  link that switches to the Players tab and highlights the check. Both are hidden when the
  tournament does not use FAF ratings, or when the viewer is not logged in.
- Lightly rate-limited per account, because the button is one click from the FAF API.
- **Looking up other players.** Under it, **Look up other players** takes FAF names or FAF ids, several
  at once (separated by commas or spaces), and shows each one's rating for *this* tournament (its board
  and as-of date), what it counts as under the tournament's per-player cap, and whether it is inside
  the rating range. Someone already signed up shows the tournament's own number and their team. It is
  for forming teams: with a team rating cap the list is added up against the cap ("Together (3
  players): 4100 of the 3000 team cap, 1100 over"), and your own rating joins the list once you check
  it. The list stays while the page is open; a name FAF does not know is said and stays in the box to
  correct.
- It is a check too: nothing is written and nobody is told. It never says whether someone is banned or
  invited, or that a signup request is waiting. For players logged in with FAF, during signups, with
  their own FAF login; at most 8 names at a time and 40 every 10 minutes per account.

### Player-chosen opponents
- Optional per tournament. Instead of the bracket pairing round one, the **top half of the seeds each choose who they play**, in seed order. LotS has always done this by DM to the tournament director; this is the same thing on the site.
- Whoever is on the clock sees a clear call to action on the Bracket tab and in the header alert, exactly like a veto turn. Everyone else can watch the pairings fill in. An organizer can pick on anyone's behalf, and can undo the last pick while the phase is still open.
- **"It is your pick" goes to the player on the clock and nobody else.** It used to be decided on every team the viewer is allowed to act for, which for an organizer or site admin is all of them - so they were told it was their pick whenever anyone was picking. Organizers now see who it is waiting on, with the "pick on behalf of" buttons.
- An optional **time limit per pick** stops one absent player stalling the event. When a clock runs out the site uses the matchup the standard bracket would have given them, so failing to pick lands you exactly where you would have been anyway rather than punishing you. There is no background timer: lapsed clocks are applied the next time anyone loads the page.
- It needs a **full bracket** (4, 8, 16, 32...). With any other field size the bracket has byes, and a bye is a free win nobody chose and nobody can pick, so there is no honest way to say whose opponent it is. Starting is refused with that explanation; if it happens mid-event on a playoff bracket the bracket is seeded normally and the reason is posted to the chat rather than stalling the tournament.
- On a two-stage tournament the pick phase runs on the **playoff bracket**, opening automatically when the Swiss stage ends. On a Swiss with no second stage it does nothing - Swiss round 1 is drawn or arranged by hand instead - and the setting says so on its label.
- **Who picks on a playoff bracket** is a choice: the **top half of the playoff seeds** (seeds 1-4 of
  8 pick from 5-8, the original rule), or **only the unbeaten** - the players who came through the
  Swiss without a loss, the 3-0s of a 3/3 stage. The unbeaten may pick anyone else who qualified.
  Everyone left over is then **drawn against each other at random, on different records where
  possible** (3-1 against 3-2), with as many such pairs as the leftovers allow - measured, the draw
  never pairs two 3-1s when a 3-1 v 3-2 split exists, and each possible draw comes up equally often.
  Each picker keeps their seed's usual slot, so the two 3-0s are on opposite sides and can only meet
  in the final; the drawn matches fill the other slots, best seed first. The draw is seeded like the
  Swiss draw: unpredictable beforehand, reproducible afterwards. If nobody went through unbeaten there
  is nothing to pick and every matchup is drawn. Both options need a playoff of 4, 8, 16 or 32.
- A third option, **only the unbeaten pick, and only from the lowest record that went through** - the
  3-0s choose among the 3-2s. Nobody else picks: everyone left is **paired by seed**, the best
  remaining seed against the lowest (with 3-0s taking two 3-2s that is seed 3 against the last 3-2,
  and 4 against 5 - where the standard bracket puts them anyway). Seeds follow the standings, then
  the sum of the scores of the opponents each player beat; choosing this option sets that tiebreak.
  A lapsed clock gives the standard matchup (1 v 8), which is a 3-2.
- **It stays open while the Swiss is played.** The Format panel locks when the stage starts, so the
  **Playoffs** panel on the Admin tab takes over: who picks (nobody, the top half, or the unbeaten)
  and the clock can be changed right up to the end of the Swiss.
- **And it can be undone after the Swiss is over.** Once the playoffs exist - a pick phase, or the
  bracket - an organizer can **undo the last pick** even after it built the bracket (the last pick is
  the one that builds it instantly, and the likeliest mis-click), or **redo the playoffs**: a fresh
  pick phase and a fresh draw, with a different setting if wanted. Both are on the Bracket tab above
  the playoffs and on the Admin tab, and both stay possible until the first playoff match starts - a
  result, a score, a pending report, or a single map or faction ban. A playoff round lengthened on
  the day keeps its length through a redo.

### Format presets
- A preset is a named bundle of settings that fills the create form in one click. It configures features; it never adds any.
- **Invitational**: 16 invited players, Swiss where three wins qualify and three losses eliminate, every match Bo1, then the eight who came through play a single-elimination playoff bracket (Bo3 to a Bo5 final).
- **Legend of the Stars (LotS)**: the same, plus Bo3 for any match that would qualify a player or knock them out, and opponent picking on the playoff bracket (the top half of the playoff seeds by default, or only the 3-0s with the rest drawn).
- Both are restricted to **global tournament directors and site admins**, and both force the tournament to the Official category. The restriction is enforced server-side when the tournament is created, not by hiding an option in a dropdown - posting the preset id directly gets a 403. Everyone can see the presets exist and what they are, so a community organizer understands why they cannot pick one.
- The preset id is stored on the tournament and its name is shown in the format line, so what a tournament claims to be is verifiable afterwards. Everything it filled in stays editable: a preset is a starting point, not a lock.

### Tournament series
- A **series** groups editions of a recurring event (e.g. a monthly cup) purely for browsing. Editions are completely independent: no qualification, no fixed cadence, no shared state.
- Anyone with tournament-hosting permission can create a series. Renaming or deleting one is limited to its creator, anyone who organizes a tournament in that series, directors, and site admins.
- A series can be chosen when creating a tournament (an optional field on the host form), or set and changed later from the Admin tab. Copying an existing tournament to make the next edition inherits its series. Livestream links are **not** copied, since they name that edition's streamers and co-casters.
- A series description supports the same formatting as other rich-text fields (headings, bold, lists, links) and is rendered on the series page. The series index shows a plain-text, two-line summary so a long description cannot swamp the list.
- Each series has a **name colour** from a fixed palette (amber, blue, green, red, purple, plain). A colour is picked automatically from the name so a list of series is not a wall of identical headings, and the owner can change it with a live preview. The colour is used on the series page, the index, and the "part of the X series" block on a tournament.
- A series can be tagged **Official** or **Community**, shown as the same green/blue badge tournaments use, with an "Official only" filter on the index.
- The index splits series into **Running now** (any edition still open or being played) and dormant ones, with dormant sorted by their most recent tournament, newest first - so inactive series sink to the bottom.
- `/series` lists every series with its edition count; `/series/<id>` shows that series' editions newest first, with each edition's format, date, status and winner, plus a "series winners" tally.
- A tournament that belongs to a series shows a "Part of the X series" block near the bottom of its overview, linking to the series page.
- Deleting a series never deletes tournaments - they simply stop being grouped.

### Status pill
- `status` is `signup` from the moment a tournament is created, **including while it waits for a scheduled opening time**, so the pill claimed "Signups open" when the server would in fact refuse a signup. It now shows a distinct, quiet **"Signups not open yet"** state (with the opening time on hover) until that moment passes.
- **Anything drawing the pill must use `statusPillLabel(t)` / `statusPillClass(t)`, never `statusLabel(status)` alone.** There are three sites - the home list, the tournament header and the series page - and the series one was missed on the first pass because it built `class="pill <status>"` and its label by hand. It also means abandoned editions there now read ABANDONED instead of their raw status. A pill needs `status`, `abandoned` and `signupOpensAt`, so any endpoint feeding one has to include `signupOpensAt` (the series editions list didn't).

### Draft visibility, and how it differs from rights
- A tournament that isn't published is hidden from **every listing**, though its page stays reachable by direct link (that's the share-link flow). So a **global tournament director had all the rights on an official event** - `isOrganizer()` has always returned true for a director on an official tournament - **but no way to find one that was still a draft**, and had to be added as an organizer just to get a link. The rights were never the problem; discovery was.
- **Visibility is deliberately wider than rights.** A director sees **every** draft on the site, community ones included, so they can keep an eye on what is being prepared. On a community draft they get a plain viewer's page: `viewer.organizer` is 0, there is no Admin tab, no Log, no `tlog`, no invites, no chat mutes, no `/secrets`, and every mutation is refused with "Organizer rights required". Look, don't touch.
- Two helpers keep that line sharp, and both take a context resolved once per request by `draftViewerCtx(req)` (these run inside filters over every tournament in the database, and `currentSession()` re-parses cookies):
  - **`ctxCanManage(t, ctx)`** - organizer RIGHTS. Mirrors `isOrganizer(t, req)` exactly, including "a director counts on official tournaments only". Keep the two in step if either changes.
  - **`canSeeDraft(t, ctx)`** - draft VISIBILITY: `ctxCanManage` OR "is a director", any category. `listVisible(t, ctx)` wraps it for listings.
- Listings covered: `GET /api/tournaments`, the series index (its edition count and "latest" were published-only for everyone) and the series detail, which previously let a director see every draft but had no notion that some were read-only. **Add any new listing to these helpers.**
- `GET /api/my_tournaments` deliberately does **not** widen: it is the "tournaments you organize" source list behind map/pool import and the qualifier picker, so it tracks rights, not visibility. A director does not see community tournaments there.
- Both listings ship a **`canManage`** flag, and a draft the viewer cannot manage is badged **"draft · view only"** with an explanation on hover. Without it a director opening someone else's community draft would just find the Admin tab missing and assume the site was broken.

### Bans: three scopes, one gate
Removing someone from a tournament was a revolving door - they just signed up again. There are now three ban scopes, sharing one record shape (`{name, reason, expires, at, by}`) and one enforcement path:

| Scope | Stored on | Set by | Applies to |
|---|---|---|---|
| **Global** | `db.tourneyBans` | site admins, tournament directors | every **official** tournament (community ones unaffected) |
| **Series** | `series.bans` | whoever can manage that series | every tournament carrying that `seriesId`, including future editions |
| **Tournament** | `t.bans` | that tournament's organizers | that one tournament |

- **`findEntryBan(t, fafId)` is the only thing that decides**, and every way into a tournament asks it: self-signup, the late-signup link, invite acceptance, an organizer adding by FAF name, and an organizer inviting. It checks widest scope first so the message names the broadest reason they are out. **Add any new entry path here, never re-derive it.**
- This closed a real hole: **`org_add_player` checked no ban at all**, so an organizer could add a globally-banned account straight into an official tournament - past a ban only a site admin or director can lift. Verified against the previous build, where that add returned `{ok:true}`.
- **Nobody can override a ban from an entry path.** An organizer who tries is told which scope caught it and where to lift it; a banned player gets a plain-English reason, an expiry if there is one, and who to contact. The tournament page also tells a banned viewer *before* they press anything (`viewer`-scoped `myBan` on the tournament GET).
- **An expired ban stops applying but is never deleted**, so the record of who banned whom and why survives. Panels keep the row, greyed and marked `expired`, and the header counts active versus expired separately.
- **Who set a ban is now shown** in all three panels. It was already stored on global bans and simply never displayed.
- The Players tab has a **Ban** action that bans and, where removal is still allowed, removes in one step - that is what an organizer means by "kick". The **ban is written first on purpose**: if the removal then fails they are banned but still listed, which is visible and fixable, whereas the other order could leave them removed and free to walk back in. Once the bracket is running it only blocks re-entry and says so.
- Only accounts with a FAF id can be banned, so a manually-added player (no `fafId`) shows no Ban button - there is nothing stable to ban.
- One client component, `banPanel()`, renders all three; the console, the tournament Admin tab and the series page differ only in wording and in where the two actions post.

### Map access is narrower than organizer rights
- A global tournament director has organizer rights on every official tournament - but they also
  **compete** in them, and seeing an unpublished map pool before it goes public is a real
  competitive advantage nobody agreed to hand them by making them a director.
- So map prep (hidden maps, unpublished pools) is gated on its own rule, not on organizer rights:

  | Who | Sees prep | Can edit maps |
  |---|---|---|
  | A named organizer of *that* tournament | yes | yes |
  | Someone holding the organizer share-link | yes | yes |
  | Caster | yes | no - the role has zero organizer powers |
  | Site admin | yes - a broken pool has to be diagnosable | yes |
  | Global tournament director (not an organizer there) | **no** | **no** |

- A director who is *also* added as an organizer of a specific tournament gets full map access
  there, as normal. Every other director power is untouched: they still organize official
  tournaments, see drafts, run the console, manage bans and the director roster.
- The **copy-maps** path is closed too. Copying reads the source tournament's pool, so it follows
  the same rule - otherwise a director could copy an official pool into their own tournament and
  read it there. The import picker only offers tournaments you may actually copy from, and the
  map counts of the others are not sent at all.
- Published maps and pools stay public to everyone, and maps already in a live veto keep their
  names, exactly as before. Nothing here changes what a normal player sees.

### Switching site-admin powers off
- Site admins compete too, and the same argument applies to them - except a site admin genuinely
  needs full access to diagnose and fix problems. So instead of restricting them, they get a
  switch: **ADMIN ON / ADMIN OFF** in the header, visible on every page.
- Switching off removes the powers **site-wide**, not for one tournament: no site-admin console,
  no admin rights on any tournament, and no map prep anywhere. It is the server that stops
  honouring them, not the page hiding buttons - a client-side flag would leave the data one
  devtools window away.
- The state lives on the account, so it survives reloads, restarts and other devices. It is
  reversible at any time by the admin themselves, and the toggle stays visible while the powers
  are off, so switching off is never a one-way door. Visiting the console while stood down
  explains the situation and offers the switch, rather than claiming you are not an admin.
- It changes **only** the site-admin role. A stood-down admin who is also a director keeps their
  director powers, and can still host. The master-password link does not undo a stand-down:
  picking the powers back up is a deliberate click, not a side effect of typing a password.
- Both switches are recorded in the audit log.
- It is **independent of "View as player"**, which remains a per-browser display toggle that hides
  organizer clutter and changes no permissions at all. The two can be used together.

### The tournament-director role, in full
A **global tournament director** is not a site admin. What the role grants:

- **Organizer rights on every official tournament** (`isOrganizer`), and hosting rights.
- **Sight of every draft on the site**, community ones included, but organizer rights only on the official ones - see Draft visibility above.
- On the site-admin console: **everything except Site Admins and Livestreams** (the Twitch / YouTube credentials). That means Approvals (publishing, see Publishing needs a second account), Proposals (see Tournament proposals), Requests (hosting, article editors, Challonge importers - approve, deny, revoke and grant on all three), Directors, Tournament bans, Allowed links, Logs, Archived and Articles. The site-admin list is the one genuine escalation left, since a site admin can do anything at all including removing directors, so it stays out - and the console's `data` payload for a director omits `siteAdmins` rather than merely hiding the tab.
- That payload is an **explicit allow-list**, not "the admin payload minus `siteAdmins`". An allow-list fails closed: a key added to the admin payload later is not silently handed to directors too.
- Because directors now own those queues, the **access-request alert** (the one that exists because three hosting requests once went unnoticed) reaches them as well, and they can dismiss it. Dismissals are per account, so silencing it for yourself does not silence it for a site admin.
- **The TD team manages its own roster.** A director can appoint and remove directors, so onboarding or removing a TD no longer waits on a site admin. Guards: the **last remaining director cannot be removed** (that would leave every official tournament without its global organizers), removing yourself warns that only a site admin can put you back, and **every grant and revoke is audited with the real account name**. That last part was previously wrong - both actions hardcoded the audit actor to the string "Site admin", so the log could not tell you who appointed whom. Harmless while only one role could do it; not harmless now.

### Chat
- Messages are grouped under a **day divider**, with the full date and time on hover. Timestamps follow the viewer's chosen time zone and time format like the rest of the site.
- A **Staff room** for organizers, casters and team captains, for official decisions without fifty players joining in. Access is enforced server-side, not just hidden: a non-captain gets 403 on both read and post. In a 1v1 event every entrant is their own captain, so it is only meaningfully narrower in team tournaments.
- **@everyone** pings every account that can open the room. Organizers only - anyone else's message is refused outright rather than quietly stripped. In the staff room it reaches captains, in a match room the two teams, so nobody is ever left a badge for a room they cannot open.
- **Replies**: any message can be quoted. The quote stores a snapshot of the parent's author and text, so it still reads correctly after the original is deleted or falls out of the retained history. Clicking a quote jumps to the original and flashes it.
- Per-tournament chat with a Global room and a room per match (created only once both teams are known). Match chats for finished matches collapse into a "Completed matches" group, minimised by default.
- `@name` mention autocomplete (Discord-style): type `@`, a filtered dropdown of players and team names appears, and the mention is highlighted in the message. A mentioned FAF player who is signed up gets a red badge on that room and on the CHAT tab until they read it.
- `!organizer` (or the ping button) flags a room for the organizers; `!roll` posts a 1-100 roll. A flagged room also raises a banner on the organizer's Overview, like a veto turn does.
- Before the bracket starts, the Chat tab carries a notice that organizers may not be around yet, with their Discord handles. It disappears once the tournament starts.
- Chats **lock two days after a tournament ends**: the history stays readable, but nobody can post into an old event to ping its organizers or players.
- A quiet unread marker appears wherever a chat is linked (the CHAT tab, match-chat links, and the room list) when there are messages you haven't seen. It is deliberately softer than the red @mention badge - a mention needs you personally, unread just means something was said.
- Being @mentioned also raises a banner on your Overview linking to the chat.
- Organizers are listed one per row with their Discord handle where they have set one.
- **Deleting a message** (organizers) leaves the rest of the room on screen - it used to empty the panel until the room was picked again - and every other open panel on that room drops the deleted message on its next poll: the room carries a revision that a deletion bumps, and a panel that sees it change loads the room again.
- Match chats are also linked from the Bracket and Vetoes tabs.
- **The chat dock.** The chats you need open on the right by themselves, as tabs, while you work through the Bracket, Matches and Vetoes tabs (`public/app.dock.js`). Manually opening one chat window at a time was the complaint.
  - **Players**: their match chat pops up as soon as both sides are known, in front. **Global** (and **Captains** in a team event) open while the tournament is in progress, without taking the front. A match chat **closes by itself once the result is confirmed** (the match is done), with a toast saying so; the next match's chat pops up when it is ready.
  - **Organizers** get nothing by default: in a big round that would be dozens of tabs. A chat **pops up when someone pings the organizers in it** (`!organizer` or the bell), in front. An organizer who also plays in their own event still gets their own match chat like any player. Casters likewise only get what concerns them.
  - **Anyone @mentioned** in a chat gets that chat popped up.
  - A tab **closed by hand stays closed** until something new arrives in it for you: a new message from the opponent in a match chat, a new mention, a new organizer ping. Reading it somewhere else (the Chat tab, another browser tab) counts as read.
  - **Hide** minimizes the dock to one button in the corner showing what is waiting; the chat stops polling while minimized. Something important (a new match, a ping, a mention) brings it back up, but never switches the chat away from under someone who is typing.
  - It **steps aside on the Chat tab**, which already shows every chat, and comes back as it was. In **streamer mode** it never opens anything by itself, so a staff or captains chat cannot pop up on stream.
  - Any chat can still be put there by hand: the 📌 next to a room in the Chats list, **Keep open on the right** in a chat panel, or a match's **Match chat** link (Bracket, Vetoes, match details), which now opens that chat in the dock instead of a popup. A finished match's chat link opens it on the Chat tab, as history.
  - Only the chat in front polls for messages; the other tabs' unread, mention and ping badges come from the normal tournament poll (`chatDock` in the tournament view, built by the server per viewer).
  - The page is **padded out of the dock's way** rather than covered - an overlay would sit on top of match boxes and swallow clicks. Below 980px it becomes a bottom sheet. Its tabs, the one in front and what was closed by hand are remembered per tournament in `sessionStorage`.

### Multi-day events
- An event can run on **several days that are not consecutive** - a Saturday and Sunday, or two whole weekends - without being advertised as one long block. Advertising a two-weekend cup as a nine-day span reads as "we play midweek too" and puts entrants off, which is the whole reason this exists.
- **`eventDate` is unchanged**: it stays the single start moment that every sort, countdown, "event starts in" chip and the check-in window use. The new `eventDays` is a sorted list of `YYYY-MM-DD` alongside it. One day, or none, behaves exactly as it always did, so nothing that reads `eventDate` needed touching.
- The **day picker** uses the multi-select everyone already knows: **click** selects just that day, **shift+click** takes the range from the last-clicked day, **ctrl/cmd+click** adds or removes one day while keeping the rest. It sits under the normal date field in both the create form and the Admin tab, and the two are bound together - typing a date selects that single day, and picking days writes the earliest one back as the start date.
- The server sorts, dedupes, drops anything that isn't a real date, caps the list at 31 days, and **forces the start date onto the earliest selected day** (keeping the time). A client can't leave the countdown pointing at a day the event doesn't run on.
- Displayed as a span rather than a list where it can be: "12-13 Sep 2026", "12-13 & 19-20 Sep 2026", "31 Dec 2026-1 Jan 2027". A chip on the home page shows the day count, the tournament header shows the span, and Game Setup gains a **Schedule** cell that says in words that there is no play on the days in between.
- **Start times per day.** Under the day picker (host form and Admin tab) a multi-day event asks **"Different start times per day?"**. **No**: every day starts at the event time. **Yes**: each later day gets its own start time (UTC, like every time on the site); day 1 is always the event time itself, so it lives in one place. The **Schedule** cell then lists every day with its start, in the viewer's time zone ("Day 2 Sun 14 Mar 2027, 16:00 CET"), and the home page's day-count chip shows the same on hover. A multi-day draft **cannot be published, or have its publish scheduled, until the question is answered**, and with Yes until every day has a time; the draft banner says so before anyone presses Publish. Drafts may be saved half-done. A published event that says Yes must keep a time on every day (a save that would leave one out is refused and changes nothing). Switching to No keeps the per-day times, so switching back loses nothing. Stored as `dayTimesMode` (`same` / `perday`) and `dayTimes` (`YYYY-MM-DD` -> `HH:MM`) next to `eventDays` (`lib/schedule.js`).

### Faction vetoes (1v1 only)
- An optional second veto that runs **per game of a series**. Enabled on the Admin tab; only offered when `teamSize` is 1.
- **The factions come after the map veto, one game at a time.** Nothing opens while the map veto runs; then game 1, and game N only once both players have finished game N-1. Without a map veto, game 1 opens straight away. The server enforces it (`factionGameWait` / `factionGameOpen` in `lib/match.js`, sent per game as `open` and, when closed, `wait`: `maps` or the earlier game it waits for) and refuses a choice with the reason ("Factions come after the map veto ...", "One game at a time: game 2's factions open once both players have finished game 1's."). The page says it too: during the map veto the picked games have no faction columns yet and a line reads "Factions come after the map veto, one game at a time"; afterwards the games still to come read "Next, once game 1's factions are done" and "After game 2". Everything that counts what you owe - the turn banner ("It's your turn to ban a faction for game 1 vs ..."), the Vetoes tab badge, the bracket link, the Matches tab button and the cross-tournament bar ("Set your factions for game 1") - counts only the open game. An organizer's undo of a map step closes the factions again until the map veto is done; choices already made are kept. (Before, each game opened as soon as its map was picked, so a player could be asked for three games' factions at once, some in the middle of the map veto.)
- On the Vetoes tab a match stays under **In progress - needs action** until its factions are done too, not just its maps.
- The organizer sets two numbers globally: **bans each** (1 or 2) and **picks each** (up to 3). Each player bans factions - denying them to their opponent - then nominates factions in order of preference. Your faction is the highest preference your opponent did not ban.
- **Picks must exceed bans.** With four factions, N bans can eliminate at most N distinct picks, so pick N+1 always survives. The server rejects an invalid pair and the Admin tab only offers valid ones, which is what makes a result guaranteed.
- **Choices are secret, enforced server-side.** The tournament payload is filtered per viewer: a competitor sees only their own bans and picks, and everyone else - opponent, organizer, caster, site admin, spectator - sees only whether each side has finished. The raw record is never sent, so reading the network tab reveals nothing. The tournament log records that a choice was made, never which faction. Once both sides finish, the result is shown to everyone.
- Organizers deliberately **cannot** act on a player's behalf (unlike the map veto) - a proxy would defeat the secrecy. They can reset one side's choices after a misclick or a substitution.
- Shown on the Vetoes tab beside each game's map. With map vetoes off, the card lists the series' games as "1st map, 2nd map, ..." so the faction column still has a row. Changing the ban/pick counts mid-tournament clears in-flight choices, since half-finished work under the old numbers can't be reconciled; raising a round's Bo adds slots for the new games and keeps existing progress.
- **Being on the clock is announced, not left to be noticed.** Faction vetoes worked from day one but told nobody they were waiting, because every "it's your turn" surface on the site was written for the map veto only. All of them now cover both:
  - The **Vetoes tab is shown when faction vetoes are on**, whether or not map vetoes are. It used to require `T.veto.enabled` and a match with `m.veto`, so a 1v1 with faction vetoes on and map vetoes off rendered **no Vetoes tab at all** - the players had nowhere to go and nothing to click. (The tab's own body always handled the faction-only case; only its visibility test didn't.)
  - The **turn banner** at the top of every tab, which also stamps a ● on the browser tab title, now fires for a faction choice: "It's your turn to ban a faction for game 1 vs Bravo".
  - The **Vetoes tab carries a red badge** with the number of games *you personally* still owe, map and faction together. This is separate from the "(n)" in the label, which counts everyone's outstanding map vetoes and is a workload number for organizers. The badge stays visible while the tab is open, unlike the unread badges: opening a chat reads it, opening the Vetoes tab does not do your veto.
  - The **cross-tournament bar** (`GET /api/my/pending`) lists faction choices, so a player sitting on another page or another tournament still sees "Set your factions for game 1".
  - The **bracket match box** gets an amber "⚡ Your faction ban →" link with a count, and the **Matches tab** an amber "⚡ Faction veto" button on your row. Both open the veto popup, which now opens for a faction-only match (it used to bail out on `!m.veto`).
  - The Matches tab no longer reports a match as **Ready** while faction choices are outstanding; it says "Picks & bans", the same as a map veto in progress.
  - The panel itself reads as a job rather than a status line: an amber **YOUR TURN** pill with the same pulsing dot the turn banner uses, and a red BAN or green PICK badge with the game ("BAN a faction for game 1") instead of "1st faction to ban (1/1)". Once you are finished it goes quiet and says "✓ You're done - waiting on your opponent", with your choices listed.
  - Everything above is driven by one client helper, `myFactionTurn(m)`, and its server twin in `/api/my/pending`. Both key off `mine.done` plus `factionNextStep`, and both return nothing for a settled match or a non-competitor - so an organizer, caster or spectator is never nagged about a veto they cannot do.

### Ratings
- **Which rating counts, and as of when**, is stated where people actually look: as the first, bold line of the **Rating requirements** box in Game Setup, and as a bordered callout at the top of the signup panel. Both come from one helper (`ratingSourceHtml`) so they cannot drift apart. It used to be a grey sentence in the Game Setup headline and another buried below the Discord help text, and players missed both.
- **The counting rating is editable at any time** (`edit_info` takes `ratingType`), not only at creation. Changing it deliberately does **not** rewrite history: everyone already signed up keeps the rating they were admitted on, and new signups use the new board immediately. A **re-pull** button next to it (`repull_ratings`) refetches every signed-up player on the current board and date and re-applies the cap; anyone FAF can't answer for keeps the rating they have rather than being wiped to null.
- **Organizers can see a player's rating on every leaderboard** - Global, 1v1, 2v2, 3v3, 4v4 - from a Ratings button in the players tab. This is **information only**: the tournament's configured rating is the only number that decides entry, the cap and seeding, and the panel marks which board that was and says so.
  - Fetched at signup (in parallel, after every entry check, and wrapped so it can never delay or refuse a signup) and stored on the player as of the same cutoff date.
  - Served **only** by `GET /api/t/<id>/player_ratings`, which requires organizer rights. It is explicitly stripped from the tournament payload, so it never reaches a normal viewer and doesn't bloat the response by five boards per player. Players who signed up before this existed, and anyone wanting fresher numbers, are fetched on demand with the asking organizer's FAF token.

### FAF renames
- A player's display name used to be stamped on at signup and never looked at again, so anyone who renamed on FAF kept appearing under their old name - in the player list, the bracket, and the 1v1 team that was named after them. There is no rename webhook from FAF, so names now resync **opportunistically**: whenever that account opens a tournament they are in, and on the cross-tournament pending sweep, which already walks every tournament and so corrects all of them at once.
- A solo team named after the player follows the rename; a team the captain has **spent their one rename on** is left alone, because that name is theirs and not a mirror of the account. Chat history is deliberately not rewritten - each message records who said it at the time. The rename is written to the tournament log.
- Organizers can also **check for renames** on the Admin tab (Player names). The check is read-only: it lists everyone whose FAF name has changed since signup, with the entry that would move with them, and nothing is written until the organizer ticks who to update - sometimes the old name is the one to keep. A player FAF does not answer for is reported as unchecked, never as unchanged, and players added by hand are counted separately.

### Vetoes tab
- Opening a **map pool** shows exactly how its veto will run before it happens: the numbered ban/pick sequence, which side acts first and why, the decider, and whether the sequence completes upfront or step by step. Players no longer meet the sequence for the first time when it is their turn.
- A tournament played in parts gets a **sub-page per part**: the Swiss stage and its playoffs (or final), or each division's bracket. The playoffs page is the one that opens once it exists.
- Each page lists the vetoes that need action first, then the results, both **in playing order, newest on top**. A Swiss round never sorts above the playoffs that came after it, and a losers-bracket round sits between the winners rounds it is played alongside. The Matches tab and the Overview's recent results use the same order.
- A **Follow** box narrows the page to one team or player (in a team event, a player follows their team), or to your own matches. Someone playing starts on their own matches, everyone else on all of them; the choice is remembered per tournament in that browser. The sub-pages count what they hold for the current choice, and an empty page points to the one that has them.
- A veto's games are **one aligned table**: game, the map with its picture (marked if it was the decider; clicking the picture opens the map), then each side's faction under that team's name, so the rows line up however long a map's name is. The table is as wide as its content rather than the whole card, so an open faction choice has room for its four buttons on one line instead of being squeezed beside a wide map column. The veto popup on the bracket is wide enough for it. Below 640px the faction buttons go two to a line and the picture sits above the map's name (one button a line on the smallest phones), resolved faction chips shrink to their letter on a phone, popups on a small phone give their content more of the screen, and the ban/pick order puts the team above its map.
- On a **finished** tournament, a Veto statistics panel shows "most banned" and "most played" maps for the page's part of the tournament. It is visible only to organizers of that tournament, tournament directors (on official tournaments), and site admins.

### Predictions
- A **Predictions** tab lets anyone logged in with FAF predict who wins every match before the tournament starts. A win is a win; the score does not matter. Logged-out visitors can look but not predict.
- **When.** A stage opens as soon as its matches can be known: when the teams are locked (the bracket the start will make is projected from the seeding as it stands), or, with opponent picking, once the seeds have chosen their opening matches. It closes the moment its first match is played - a result, a live score or a submitted score - and taking that result back does not reopen it. The organizer can close a stage earlier, and reopen it as long as none of its matches has been played.
- **Every format.**
  - Single and double elimination, divisions included: the winner of every match, in a bracket that fills itself in as you pick, so a later match always shows the two teams your earlier picks put there. Changing an early pick drops the later picks it invalidates. Byes decide themselves.
  - Swiss: every team's final record (3-0, 3-1 ... 0-3), because the pairings after round one depend on results and cannot be predicted as matches. When the field splits evenly (16 at 3/3, say) the page shows how many teams each record will end up with.
  - A Swiss with playoffs or a final has a **second stage** for those matches, which opens only once the Swiss is complete and they exist. With divisions each division's final, or its playoffs, is a stage of its own, opening when that division's Swiss is complete and its final or playoffs are drawn.
  - FFA: the champion.
- **Private until closed.** Nobody's picks are sent to anyone, organizers included, until the stage closes; then everyone's can be viewed from the leaderboard.
- **Out of date predictions.** A prediction remembers the draw it was made for (the opening matches, or the Swiss field and format). If the organizer reseeds, moves a team between divisions or changes the format before the start, earlier predictions are flagged and have to be made again; one still out of date when the stage closes counts for nothing.
- **Scoring.** Right, wrong and still to play, per predictor. A pick is wrong as soon as it cannot come true (that team is already out), and a match left unpicked counts as wrong. A prediction is **perfect** when every stage was predicted and every pick came true; matches never played (an early finish) do not count. The organizer can put up a **prize for a perfect prediction**, shown at the top of the tab, and once the tournament is over the tab names everyone who earned it.
- The tab's badge and a line on the Overview remind a logged-in viewer whose prediction is missing, out of date or incomplete while a stage is open.
- Stored on the tournament (`predictions`, keyed by FAF id, and `predict` for the settings and locks) and never put in the tournament payload: the page gets a summary (what is open, how many have predicted, whether you have), and the tab reads `GET /api/t/<id>/predictions`.

### Hall of Fame
- Players only, and only FAF accounts: a team's win counts for every player on it who signed up with their FAF account (1v1 or team games alike), and every such player gets an entry. With divisions, a tournament's win is the top division's. A tournament that ended early with several players still in (a qualifier) has no winner.
- It shows since when it tracks: the day of the first tournament with signups by FAF account (on the live site 20 July 2026). Players of older tournaments, from before FAF login, have no FAF account on record and do not count.
- **Imported (Challonge) tournaments** count nobody by themselves: Challonge only knew the entries. On an imported tournament's Admin tab, site admins and tournament directors can add the FAF accounts that actually won it (a FAF name or FAF id, checked against FAF); each gets a win and an entry. Directors get the Admin tab on imported tournaments for this only. Logged in the tournament log and the site audit log.
- Ranked by championships, then tournaments entered; hovering a Wins number shows the tournaments won. Search by name (any part of it) or exact FAF id, 100 players to a page. The search and page are kept in the address so a result can be linked, and the # column is always the place on the whole board.

### Keyboard shortcuts
- Single keys, no modifiers: **F** shows players instead of team names in the bracket, **S** toggles streamer mode, **V** toggles view-as-player (organizers only).
- All three are rebindable in Display settings: click the key, press the one you want, or clear it to switch that shortcut off. Two actions can't share a key - binding one takes it from the other.
- Shortcuts are ignored while you're typing in any field and while a dialog is open, and they only affect your own screen.

### Streamer mode and view-as-player (personal, per-browser toggles)
- A **caster** opening a tournament that is already under way gets streamer mode switched on automatically, so nobody has to remember before going live. It is a one-time default per tournament, not a forced state: switch it off and it stays off, because streamer mode is a single per-browser flag that re-applying would fight over. Casters keep the toggle and the shortcut key as normal.
- **Streamer mode** hides match results, scores, and who has advanced (a later slot shows "Winner of WB R1 M1" instead of the team), plus elimination styling and the standings table - for on-stream reveals. Each completed match has a "Reveal result" button to un-mask it one at a time; reveals persist across refreshes. Streamer mode only affects your own screen and never changes permissions.
- **View as player** (shown only to organizers/admins) hides the organizer and admin controls on your screen so you can browse a tournament as a regular participant. It is a display filter only and does not change your actual permissions. The maps are shown as players get them too: secret maps as "Hidden Map N" until they are played, and no hidden (unpublished) maps or pools; switching it off brings the real ones back.

### Home page
- Sections, in order: **Waiting for your approval** (directors and site admins, when there is a draft they may approve - see Publishing needs a second account), **My tournaments** (where you organize, play or cast, until they finish), **My drafts** (drafts you are a named organizer of), **Drafts** (everyone else's drafts - only directors and site admins see these, view only where they have no rights), **Ongoing**, **Upcoming / Open** sorted by whichever starts soonest (undated events last), and **Completed**, split into years automatically and paged 50 at a time, so an archive of thousands stays usable.
- **Every section folds**, and stays folded in that browser (`localStorage`). Completed starts folded. A director who does not need other people's drafts folds **Drafts** away.
- **Tags** after Official / Community say what you are in a tournament: **TO** (red, a named organizer - a director's blanket rights over official events do not count), **PLAYER** (signed up and accepted) or **CASTER**. The list API sends this per viewer as `me`.
- **Filters** above the list: Community / Official, team size (1v1-4v4 always, larger sizes and FFA when there are any; several at once), a name search (also matches the series name), and the tournament series. They apply to every section and to the calendar; **Reset filters** clears them.
- **Calendar.** A List / Calendar switch (remembered per browser) shows the same filtered tournaments as a month (`public/app.calendar.js`). Each sits on its day at its start time in your own time zone, a multi-day event once per day with that day's own start ("1/2", "2/2"). Official and community are coloured apart, drafts are drawn dashed, and yours are marked. Directors and organizers can **show or hide drafts** (remembered). Undated tournaments wait in a tray under the month. The month you were on survives a reload in that tab. On a phone the grid becomes an agenda of the days that have something.
- **Moving by drag and drop.** Drag a tournament to another day to move it; drop an undated one on a day to give it that day. Only organizers (and directors on official events) can, and only before the tournament starts. A draft moves at once; a published one asks first, saying how many are signed up. The whole timeline moves by the same number of days - the event days, the per-day times, when signups open and close, and the check-in deadline - and the start time stays the same. A scheduled publish is left alone, so moving a draft earlier can never make it publish itself on the spot. Server: `POST /api/t/<id>/move_date` with `{ days }` or `{ date }`, logged in the tournament log.

### Drafts and scheduled publishing
- Unpublished tournaments are listed under **My drafts** for their organizers (see Home page above), and under **Drafts** for directors and site admins.
- **With FAF login on, nobody publishes alone**: see Publishing needs a second account below. Without FAF login the old flow stays: a draft can be published immediately or **scheduled** (enter a UTC date and time and it publishes itself), and a pending schedule is shown on the draft banner and can be cancelled.
- There is no background timer either way - a schedule is applied whenever tournaments are listed or opened, which covers every way a tournament becomes visible.

### Publishing needs a second account
With FAF login on, one stolen account must not be able to put anything in front of the public. So nobody publishes their own tournament: an organizer requests it, and a second account approves.
- **Requesting.** The draft banner has **Request to publish** (as soon as it is approved) and **Request for this time** (a UTC date and time), and says that a second tournament director must approve it. It then shows who requested it and when; **Withdraw the request** takes it back.
- **Who may approve.** A tournament director or site admin (powers switched on) who **did not request** it, **did not write any of it**, and has had the role for **at least 3 days**. "Wrote" means created it, imported it, or saved a change to what players will read while it was a draft (`t.contentEditors`). That is recorded by a wrapper around every tournament POST, so no endpoint can forget it. The 3-day wait exists because a director can appoint directors: without it a stolen director account could appoint a second account of its own and approve with it. The appointment is in the Logs meanwhile, for everyone else to see. Rejecting needs no wait.
- **Where it waits.** The console opens on **Approvals**: what waits, who requested it, who wrote it, and the latest decisions. The home page has a **Waiting for your approval** section, the drafts carry chips (waiting for approval, changed since requested, approved, rejected), and the bar at the top says how many wait (dismissible until a new one comes in).
- **Approving.** The approver opens the tournament, reads what players will see, and uses the **PUBLISH REQUEST** box above the tabs: **Approve and publish** (or **Approve for** the requested time) or **Reject** with a reason. The organizers see the reason on the draft banner until they request it again, and in the bar at the top for 3 days.
- **What is approved is what was requested.** A fingerprint covers everything players read: name, category, briefing, rewards, sponsors, lobby options, mods, livestreams, prize, images, news, maps, pools, division names and the predictions prize. A change after requesting marks the request **changed since requested**, and it cannot be approved until an organizer requests it again. The approver's page sends the fingerprint of what they looked at, so a change while they were reading is refused too. A change after a timed approval stops it from publishing. Settings that are not content (signups, team counts, dates, the format) do not affect a request.
- **Imports** from Challonge arrive as drafts the importer has already requested to publish.
- **Schedules set before this existed** no longer publish by themselves. The banner shows the old time: **Request to publish** keeps it, **Drop the old schedule** removes it.
- **The log.** Every step (requested, withdrawn, approved, rejected, published on schedule) is in the tournament's Log tab and the site Logs, with both names ("approved by X (requested by Y)"). A published tournament's Admin tab → Info has a **Publishing** line: who approved it and who requested it.
- **Not covered:** changes to a tournament after it is published go live straight away, as before (links are still checked, see Allowed links).
- **Without FAF login** there are no accounts to tell apart, so this is off: the old Publish button stays and the console has no Approvals tab.
- Server: `POST /api/t/<id>/publish_request {publishAt?}`, `publish_withdraw`, `publish_approve {fp}`, `publish_reject {reason}`. `publish` answers 403 while FAF login is on. State: `t.publishReq`, `t.publishApproval`, `t.publishRejected`, `t.contentEditors`.

### Allowed links
- Text people write may only link to, or show pictures from, the sites on a list that tournament directors and site admins keep: console → **Allowed links**. It starts as faforever.com, discord.com, discord.gg, discordapp.com and discordapp.net.
- A site covers its subdomains (faforever.com allows forum.faforever.com), matched on whole names: notfaforever.com and faforever.com.example.org are not allowed. Typing "https://www.Twitch.tv/x" into the list adds twitch.tv.
- Checked whenever text is saved: the host form, briefing, rewards, sponsors, lobby options, mods, livestream URLs, news posts (new and edited), series descriptions and FAQ articles. A save with a link to another site is refused, naming the site and the allowed ones. Only `[text](url)`, `![alt](url)` and livestream URLs are links; a bare address stays plain text and is never clickable.
- On the page, a link or picture to a site that is not allowed (older text, or a site removed later) shows as plain text and says why on hover. Livestreams and an import's "View on Challonge" link work the same way, and the Livestreams panel on the Admin tab warns the organizer.
- Twitch, YouTube and Challonge are not on the starting list, so livestreams and Challonge links show as text until a director adds them. Every change to the list is in the Logs.
- `lib/links.js` on the server and `linkOk()` in `public/app.js` on the page. Stored in `db.linkSites` (absent means the starting list).

### Livestreams: live now
- On a tournament's days, the **Livestream** panel on the Overview says which stream is on air: a red **LIVE NOW** tag and, as on Twitch, a red person with the number watching ("1,234", from ten thousand "12.3K"). The panel's edge turns red while one is live. Offline, unknown or not checked: nothing, as before.
- **Only on the tournament's own days**, so an old event, or another event on the same channel, never says live: each day of the event from 1 hour before its start to 12 hours after it (a site admin can change both on the console; a day without a start time: that whole UTC day and the night after it), and never once the tournament is finished, abandoned or imported. A tournament without a date is never checked.
- **Twitch** (`twitch.tv/<channel>`): the Helix "Get Streams" API, with an app access token (client credentials: nobody logs in, nobody is asked to consent). All of a tournament's Twitch channels in one request, at most once a minute.
- **YouTube** (a channel: `youtube.com/@handle`, `/channel/UC...`, `/user/...`, `/c/...`; or one video: `watch?v=...`, `/live/<id>`, `youtu.be/<id>`): the YouTube Data API v3, with an API key. A video link costs 1 unit per check. A channel link reads the channel's newest 25 uploads (`playlistItems.list`) and asks `videos.list` which of them is live: 2 units of the daily 10,000 per check, at most every 3 minutes, so at most about 520 units per channel for a day with a start time (13 hours). `search.list` is not used: it is limited to 100 calls a day. A channel can hide its viewer count; then only LIVE NOW shows.
- **Only while someone looks.** The server asks when a tournament is opened or polled, keeps the answer, and never makes the page wait for it (the next poll brings the fresh answer). Nothing runs in the background. When an API fails, the last answer stays for up to 10 minutes and then the badge goes away; failures are logged at most once per 10 minutes.
- **Only allowed links.** A livestream on a site that is not on the Allowed links list shows as plain text (see above) and is not checked, so Twitch and YouTube must be on the list.
- **Off until configured.** A site admin sets the credentials on the console, **Livestreams** tab (decision 57): the Twitch client id and secret (an application registered at dev.twitch.tv: Register Your Application, OAuth redirect `http://localhost`, client type Confidential, then New Secret), the YouTube API key (Google Cloud: enable YouTube Data API v3, Credentials, API key, restricted to that API), how often each is asked (default 60 s and 180 s) and the window around each event day (default 1 h before, 12 h after), plus an on/off switch. **Test** buttons try the values in the form against Twitch and YouTube before saving. A secret is write-only: the console shows whether one is set and its last 4 characters, never the value, and the Logs say what changed but never to what. Stored in `db.liveCfg`; the environment variables `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `YOUTUBE_API_KEY` still work as the fallback (the console says where a value comes from). Without any credentials nothing is checked and the page looks as before. Either platform works alone.
- `lib/livestreams.js`. The tournament view carries it as `streamLive`, one entry per livestream in their order: `{live: 1, viewers}` (`viewers` null when hidden), `{live: 0}`, or `null` (not known, or not a Twitch / YouTube link). Absent outside the tournament's days and without credentials.

### Rewards by place
- The Rewards panel on the Overview shows the places like a podium: one row per place with a medal-coloured number (gold, silver, bronze for 1, 2 and 3), the reward, and its cash on the right. The overall cash prize box stays on top, and any other reward text goes under the rows. Next to Sponsors, Rewards now takes the larger share of the row (3:2); on a phone they stack.
- **Editing** (host form, and Admin tab -> Info -> Rewards): a row per place - the place (1, 2, 3, or a label like 5-8 or MVP; "1st", "#1" and "3rd place" are read as 1 and 3), the reward, and the cash - with **+ Add a place**, the currency, and the total. **Use as the overall cash prize** copies the total into the overall prize. A row with neither a reward nor cash is ignored, so the three empty rows a new form starts with need no deleting.
- **Old text**: when the rows are empty and the rewards text has lines like "1st - Champion avatar + $160", the Overview already draws them as rows (two such lines at least, without the `**` that wrapped them), where they are in the text: a heading over a group of places stays over it ("### Kings" with its 1st to 3rd, then "### Princes" with its own), and any other text stays before or after them as written. **Read the places from the rewards text below** on the Admin tab turns them into real rows (place, reward, cash and the currency from $, EUR or RUB) and takes those lines out of the text; nothing is stored until it is saved. It is offered only when the places are one group: the rows are a single list without headings, so places under two headings stay in the text.
- Plain text, no links. Copying a tournament copies the rows. Stored as `t.rewardPlaces` (`[{place, text, amount}]`, at most 16) and `t.rewardCur`, only when there are rows; the publishing fingerprint covers them (and is unchanged for tournaments without any, so no request went stale with the update). Server: `create` and `edit_info` take `rewardPlaces` and `rewardCur`.

### Tournament proposals
Anyone with a FAF account can build a tournament they would like to see and **propose** it to the TD team instead of running it: a tournament director takes it over and runs it, or says what is missing.
- **Building one.** Without hosting rights the Host tournament button offers **Propose a tournament**; someone who may host gets the choice "Host it myself / Propose it to the TD team" on the form. It is the normal form and the normal draft (format, rating limits, maps on the Maps tab, mods, rewards), without the Official/Community choice: the director decides that. The date can stay open. Up to 5 open proposals per account; nobody banned from official tournaments can propose.
- **Proposing.** On the draft's page **Propose to the TD team** asks three things: may the director who takes it over change **the maps, map pools and vetoes**, and **the format and bracket** (each ticked by default; untick what has to stay exactly as set); after the takeover, **hand it over** (stop being an organizer, but keep seeing it) or **stay a co-organizer**; and an optional note to the TD team ("any Saturday in November, I can cast it"). A host's own draft can be proposed the same way, and turned back into an own draft (**Host it myself instead**) while it is not with the TD team.
- **While it waits nothing in it can change** (every change is refused with "Withdraw it to change something"), so what a director reads is what they take over. **Withdraw** takes it back. If no director decides within **28 days** (the TD team can set 7 to 90 on the console), it comes back to the proposer by itself, with the reason "no tournament director took it over within 28 days".
- **For the TD team.** The console's **Proposals** tab lists what waits, oldest first, each with everything: the format and match lengths, the date, signups and check-in, rating limits, the maps and pools (with map names, unpublished ones included: a proposal is reviewed as a whole), vetoes, rewards, mods and lobby options, the description, the note and the proposer's answers, plus the recent decisions and the timeout. The home page has a **Proposals waiting for a TD** section, the bar at the top says how many wait (dismissible until a new one comes in), and the proposal's own page has a box with the same buttons.
- **Take it over** ("I will TD this"): the director chooses Official or Community and can add a note ("we run it on 7 Nov, OK?"). They become its organizer; the proposer's side is removed unless the proposer asked to stay. **Decline** needs a reason ("the map pool is missing"), and it goes back to the proposer's drafts with that reason, to fix and propose again. A director cannot decide on a proposal they proposed or organize.
- **Then it is a normal draft run by that director, with one rule more: publishing it needs a second director.** The director who took it over can request publishing but never approve it (on top of the decision 51 rules: not the requester, nobody who wrote it, nobody new). So it goes: player proposes, director 1 takes it over, director 2 approves publishing.
- **What the proposer kept.** If they asked that the maps or the format stay as proposed, saving a change to them is refused for everyone else, with their name and how to lift it: the maps covers maps, pools, round assignments, secrecy and the map and faction veto settings; the format covers the format panel (bracket type, team size, match lengths, divisions, seeding method, the opponent pick), per-round and per-match lengths, the 3rd place match, the playoff settings and the early end, and the bracket starts with the proposed lengths whatever the start dialog says (the dialog shows them, locked). Running the event (seeding, results, check-in, round 1 pins, the division split) stays with the director. The Format panels and the Maps tab say what is kept. **Only the proposer can lift it** (Proposal box above the tabs), or a site admin with a reason, which goes into the log.
- **Giving it back.** Before it is published and started, the director (or a site admin) can give it back with a reason: it becomes the proposer's draft again, with the organizers it had.
- **Credit.** Once published, the Overview says "Proposed by <name> and run by the TD team". The proposer hears about every decision in the bar at the top for 3 days, and on the draft itself.
- **The "Taken over" box can be closed** (the x at its top right): it stays closed for that account on every device, and only shows again if the proposal is taken over again (after it was given back). Closing it also hides what is inside it: the buttons to lift what the proposer kept, and the director's Give it back.
- Everything is in the tournament log and the site Logs (proposed, withdrawn, taken over, declined, came back, given back, lock lifted). Without FAF login there are no accounts, so there are no proposals.
- Server: `POST /api/tournaments {proposal: 1}`, then `POST /api/t/<id>/` `proposal_submit {lockMaps, lockFormat, keep, note}`, `proposal_withdraw`, `proposal_take {category, note}`, `proposal_decline {reason}`, `proposal_release {reason}`, `proposal_unlock {which, reason}`, `proposal_drop`, `proposal_close` (the "Taken over" box, for this account: `profiles[id].closedProps[<id>]` = the takeover's `takenAt`); console `proposal_days {days}`. State `t.proposal` (`by`, `state` draft/proposed/taken, `lockMaps`, `lockFormat`, `keep`, `note`, the taker, `last`, `history`), `db.proposalCfg`, `profiles[id].seenProposals`. Client: `public/app.propose.js`.

### Dates and time zones
- An optional **overall cash prize** (currency plus a number, USD/EUR/RUB) is stored separately from the free-text Rewards and shown as its own box at the top of them, so it reads at a glance and can be reused in listings. The amount accepts digits only. It also appears on every home-page listing, so a prize no longer has to be written into the tournament name.
- Description, Rewards, Sponsors and Lobby options accept **pasted screenshots and inserted images at creation time**, not only when editing later. There is no tournament to attach an image to until it exists, so images pasted on the host form are held in the browser and uploaded the moment the tournament is created.
- **Several images, side by side** (decision 71). "Insert an image" takes several files in one go, and a paste of several does the same; they land in the order given. Images on one line sit next to each other (wrapping when the line is full); an image on a line of its own sits under the text before it. A new image right after another joins its line, so inserting a few in a row builds a row; press Enter between two to stack them. While a text field on the Admin tab has changes that are not saved, the page does not redraw itself with other people's changes, so nothing inserted or typed there is lost before Save. Before, the first image was dropped when the next one was picked before saving, and both showed under the briefing.
- The event date and its days are set under Admin tab → Info; signup open/close and the **check-in deadline** under Admin tab → Signups. All in UTC. The Teams tab shows the deadline read-only to players.
- The **check-in deadline** can be set when creating a tournament as well as afterwards on the Admin tab.
- Optional event date and time (entered in UTC) per tournament, editable any time. When an event date is set, **check-in only opens on the day of the event** - trying earlier tells the player exactly when it opens rather than just failing. Organizers can always check a team in.
- Stored in UTC, displayed in each viewer's chosen time zone (remembered per browser). The Completed list is ordered most-recent-first.
- Display settings (the gear icon) also choose the **date format** (`7 Jul 2026`, `07/07/2026`, or `2026-07-07`) and the **time format** (24-hour or 12-hour). These are per browser. Note that the placeholder inside a native date-picker field follows the browser's own locale and cannot be overridden by the site.
- The overview's "latest update" news block is hidden once a tournament is finished.

### Importing from Challonge
- Import a completed Challonge tournament as a read-only archive via the Import button. Bracket topology, per-game series scores, and final placements are reconstructed.
- **Two-stage events** (group stage then playoff) are handled: only the final stage becomes the bracket, and each Challonge group is imported as its own standings table (W-L and game record). Previously the group matches were mixed into the bracket, producing a nonsense tree full of TBD matches.
- **Non-bracket formats** (free-for-all, round robin, swiss) import as a results table instead of being refused. The Bracket tab points at Standings for these.
- Challonge does not record team size, so an imported event is labelled "Imported from Challonge" with the original Challonge format, rather than guessing a format. Each participant becomes a one-slot team. (It used to hard-code 2, which mislabelled 1v1 events as 2v2.)
- A Challonge API v1 key is entered per import and never stored.
- With FAF login on, an import arrives as a draft that the importer has requested to publish, and waits for a second account like any other tournament.

---

## Roles and access

Access is by FAF identity when FAF login is on. The roles:

- Adding someone by raw FAF id (directors, organizers, roles) resolves the id to their real FAF login, so lists show a name rather than "FAF 123456".
- **Site admin** - a FAF-linked identity with full control of the server, including deletion. Site admins are managed in the `/siteadmin` console (add/remove by FAF name or id, with a last-admin guard). The `ADMIN_PASSWORD` is not itself an admin login; it is used once to *link* the currently logged-in FAF account as a site admin (log in with FAF, then submit the password on `/siteadmin`). Because that link always re-adds, the password holder can never be locked out.
- **Tournament director** - has organizer rights on all official tournaments, approves other people's tournaments for publishing, takes over (or declines) tournaments players propose, and keeps the list of allowed link sites, plus a director console (bans, logs, archived tournaments, articles). Managed by site admins.
- **Proposer** - any FAF account. Without hosting rights you can still build a tournament and propose it to the TD team, who run it (see Tournament proposals).
- **Organizer** - whoever creates a tournament, plus anyone an organizer adds. **Any organizer can add or remove any other organizer** in the Organizers panel (by FAF name or id), or leave the team themselves - it is trust-based. The one guard: an organizer cannot remove the *last* organizer and leave the event with nobody to run it; a site admin still can. Removals are written to the tournament log and the site audit log under the name of the organizer who did it.
- **There is no organizer link.** With FAF login on, organizers are recognised by their FAF account and only by that. The tournament's legacy admin token - which the old organizer link carried, and which the creator's browser is still handed at creation - grants nothing: no organizer rights, no map access, and no seat via `claim_organizer` (which now answers 410 and says to ask an organizer). That is also what makes a removal real. It used to keep working after the link left the UI, so an old link from Discord history made whoever opened it an organizer, and a removed organizer kept full power through it. With FAF login off the token is the only credential there is, so it still works there.
- **Editor** and **Importer** - request-or-grant roles. A user can request the role and a site admin approves in the Requests tab, or a site admin grants it directly. Importer allows using the Challonge importer; editor allows editing content as configured.
- **Captains** - with FAF login on, captains act by their FAF identity: they draft on their turn, invite/approve teammates, ban/pick in the veto, report their matches, and get one team rename in team games.
- **Bans** - site admins and directors can ban FAF accounts from participating.
- **Caster** - a FAF account granted read access to everything on one tournament: every chat room (and they may post in them), hidden maps and pools, and all vetoes. Zero organizer powers - no Admin tab, no Log, no mutations. Added and removed on the Admin tab by any of that tournament's organizers, by FAF name or id. Exposed to clients as `viewer.caster` on `GET /api/t/<id>`, granted with `add_caster` and revoked with `remove_caster`. This replaced the old `?streamer=<token>` share link, so access is bound to an account and a leaked URL grants nothing.
- **Everyone else** - the public view is read-only plus signup.

### API access for the desktop client
The FAF desktop client can't receive the site's httpOnly cookie, so requests may instead carry
`Authorization: Bearer <FAF access token>`. The token is validated against FAF itself, cached in
memory for 60 seconds per token, and turned into the same session object a cookie login produces -
so every permission check (site admin, director, organizer, captain) behaves identically and
nothing extra is written to `db.json`. The client sends a current token on every request, so the
rating lookups at signup and organizer add work as they do on the site.

The one limitation: a Bearer session exists only for the duration of a request, so the server
cannot act for that player while they are offline. Every current token use is inside a request
handler, so nothing is affected today; a future background job (e.g. a scheduled rating refresh)
would need its own solution.

---

## Architecture

Plain `http` server, no framework, JSON file storage. The code is split into small modules; there is still no build step and no runtime dependency.

### Bandwidth
The tournament page polls a full snapshot every 4 seconds, so three measures keep that cheap. All are transparent - no page looks or behaves differently:

- **gzip.** API responses over 1 KB and static JS/CSS are gzipped via Node's built-in `zlib` (no dependency). A 64-player bracket snapshot goes from ~24 KB to ~3.5 KB; the client bundle from ~550 KB to ~140 KB. Static files are compressed once and cached in memory, since the container re-clones on start and they cannot change while the process is alive.
- **Scripts and the stylesheet are kept by the browser.** The page asks for them as `?v=<the
  server's start time>`, which changes at every start, so they are served `private, max-age=31536000,
  immutable`: a new tab takes them from the browser's cache instead of fetching ~140 KB again, and an
  update brings new addresses. Only the version the running server puts in its page is kept; any
  other version (an open old page, or the other server during an update), the page itself and the
  API stay as before. `private` keeps them out of Cloudflare and any other shared cache, so a cache
  in front that ignores the `?v=` can never hand out an old file after an update.
- **The first page waits for every script.** It is drawn once the login check has answered and every
  script on the page has run (DOMContentLoaded). It used to be drawn on the login check alone, so a
  page opened in a new tab could be drawn while a later script was still on its way, and stayed blank
  until F5.
- **ETag / 304.** Successful GETs carry an ETag hashed from the response body, so a poll that finds nothing changed (the common case) returns an empty 304. This needs `Cache-Control: private, no-cache` rather than `no-store`, which still forces revalidation on every use, so nothing stale is ever shown. The tag is computed from the response built for *that* viewer, so an organizer and a spectator can never share a cache entry.
- **Chat panels are independent instances.** `mountChat()` returns a self-contained panel with its own room, history, `since` cursor, reply state and poll timer, registered in `_chatInstances`. This used to be module-level state, so a second mount silently killed the first - fine when only one chat could be on screen, impossible once a chat can sit in the dock while another is open. Two consequences worth knowing: everything inside a panel is addressed by **class, not id** (two panels on screen would otherwise fight over the same nodes), and a panel whose host has left the DOM **reaps itself on its next tick**, which also fixed a long-standing leak where closing a chat popup with Escape or a backdrop click left its interval polling forever. `stopChatPoll()` still exists and still tears down every transient panel on redraw, but deliberately spares the one in the dock.
- **Hidden tabs stand down.** The 4-second tournament poll and the chat poll skip while `document.hidden`, and fire immediately on `visibilitychange` so returning to the tab never shows a stale bracket. The 30-second alert poll deliberately keeps running in the background, so someone waiting on a veto turn still gets the banner.

```
server.js            HTTP layer: router, auth/OAuth, sessions, static + image serving,
                     storage (loadDB/saveDB with self-healing migrations), audit,
                     hosting approval, roles (site admins, directors, editors, importers, bans)
challonge.js         Challonge import
lib/util.js          leaf helpers (ids, names, dates, base64url, entity lookups, ...)
lib/bracket.js       pure bracket math (seeding, sizing, best-of validation, per-round Bo lists)
lib/match.js         match core + veto engine (create/route/evaluate/finalize with optional
                     forced winner, builders, pools, ban/pick sequence, A/B)
lib/swiss.js         Swiss standings/pairing/progression
lib/ffa.js           FFA groups/points/ranking/rounds
lib/teams.js         team formation (open create/join/invite, draft, divisions, seeding)
lib/predict.js       predictions: stages, the bracket as a graph, validation, locks, scoring
lib/maps.js          map lookups and the public (id-stripped) map view
lib/schedule.js      per-day start times of a multi-day event, moving an event by whole days
public/index.html
public/app.js        client (loaded first; shared globals, helpers, streamer/player-view state)
public/app.home.js   client (home, tournament shell, overview, header toggles, poll loop)
public/app.entrants.js  client (players, teams/draft/open-team invites, start config)
public/app.bracket.js   client (bracket/rounds, per-round Bo, bye hiding, veto, veto stats, team popup)
public/app.results.js   client (report/forfeit, standings, chat, admin, routing)
public/app.predict.js   client (Predictions tab)
public/app.calendar.js  client (home page calendar, drag and drop)
public/app.dock.js      client (the chat dock on the right)
public/style.css
docker-compose.yml
```

The client is delivered as several ordinary (non-module) scripts loaded in order; together they run in one shared global scope, exactly as a single file would.

### Storage
A single JSON file at `DATA_DIR/db.json`, keyed by `tournaments`, `sessions` (FAF login), `oauthPending`, `auditLog` (capped at 5000), `hostRequests`, `hostAllowed`, `siteAdmins`, `directors`, `editorAllowed`/`editorRequests`, `importerAllowed`/`importerRequests`, `tourneyBans`, `profiles`, `articles`, and `series` (tournament series; each tournament may carry a `seriesId`). Per-user chat `@mention` pings are tracked per tournament. Map preview images are written as binary to `MAP_IMG_DIR` and served from `/map-images/<file>`; `db.json` stores only the filename.

**FAF tokens are encrypted at rest.** A logged-in session carries that player's FAF access and refresh tokens so the server can read their rating on their behalf. Those are live credentials, so they are stored as AES-256-GCM ciphertext (`session.faf.enc`) rather than plain text: a copy or backup of `db.json` exposes no usable token. The key is derived from `FAF_CLIENT_SECRET`, which is already required for OAuth and already lives only in the container environment, so there is nothing extra to configure. Sessions created before this change are re-wrapped automatically on first boot.

Consequence: **rotating the FAF client secret makes existing session tokens unreadable.** Nobody is logged out (identity is stored separately, in the clear) but rating lookups will ask affected users to log out and back in, which mints fresh tokens. Decryption failure is always handled this way rather than by throwing.

On load, `loadDB` runs small self-healing migrations: legacy "premade" tournaments are converted to the create/join/invite model, and teams with stale member ids (from an old withdrawal) are repaired. These only touch data during signup and never remove a team that has real players.

---

## Run it

Any Docker host:

```
docker compose up -d
```

Edit the repo URL in `docker-compose.yml` to point at your fork. The container clones the repo at start and runs `server.js` - no image build needed. It listens on port 8090. Data lives in the `faf_tourney_data` volume and survives restarts; deleting the volume deletes all tournaments.

### On FAF's cluster

FAF runs the site from the image in `Dockerfile` (deployment: `apps/faf-tournaments` in [FAForever/gitops-stack](https://github.com/FAForever/gitops-stack)).

- **Releasing is pushing to `main`.** The `Image` workflow checks the files parse, builds the image and publishes it to Docker Hub as `faforever/faf-tournaments:latest`. The cluster notices a new `latest` within a couple of minutes and swaps the container itself. No tag, no PR to FAF, no restart by hand.
- **Rolling back:** every image is also tagged with its commit (the first 12 characters of the hash). Point `latest` back at the previous one, or revert the commit on `main`.
- **Health:** `GET /healthz` answers `ok` while the process is up. If the server cannot write its data folder (a volume the `node` user, uid 1000, may not write to), it keeps running and still answers 200 - a liveness probe must not restart it and throw away what is in memory - but the text says `ok (saving fails: EACCES)`, it says so loudly in the log at start, and site admins and directors get a red banner on every page. Without that it would run from memory and lose everything since its start at the next deploy.
- **Shutdown:** the cluster stops the old container with `SIGTERM`; a save still waiting in its debounce is written first, and so is one that a request still in flight schedules after that (on process exit).
- Data is the same `db.json` plus image folders, on a persistent volume mounted at `/data`.

### Environment variables

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default 8090). |
| `DATA_DIR` | Where `db.json` is stored (default `./data`). |
| `ADMIN_PASSWORD` | Bootstrap for site admin: log in with FAF, then submit this password on `/siteadmin` to link your account as a site admin. Not set = the console can't be bootstrapped. |
| `FAF_CLIENT_ID` | FAF OAuth client id. |
| `FAF_CLIENT_SECRET` | FAF OAuth client secret (never in the repo). |
| `FAF_REDIRECT_URI` | Must exactly match what FAF registered, e.g. `https://your.host/auth/faf/callback`. |
| `MAP_IMG_DIR` | Optional. Where map images are written (default `DATA_DIR/map-images`). Set to relocate them to another drive. |
| `FAF_HYDRA_HOST` | Optional. FAF's login server (default `hydra.faforever.com`). `hydra.faforever.xyz` on FAF's test cluster. |
| `FAF_API_HOST` | Optional. FAF's API (default `api.faforever.com`). `api.faforever.xyz` on FAF's test cluster. |
| `TWITCH_CLIENT_ID` | Optional fallback. A Twitch application's client id, for "live now" on the Livestream panel. Normally set on the console instead (Livestreams tab); a value saved there wins. Needs the secret too. |
| `TWITCH_CLIENT_SECRET` | Optional fallback. That application's client secret (never in the repo). |
| `YOUTUBE_API_KEY` | Optional fallback. A Google Cloud API key with the YouTube Data API v3 enabled (never in the repo). |
| `LIVE_TWITCH_EVERY_S` | Optional fallback. Seconds between two checks of a Twitch channel (default 60; settable on the console). |
| `LIVE_YOUTUBE_EVERY_S` | Optional fallback. Seconds between two checks of a YouTube link (default 180; settable on the console). |

FAF login is active only when all three `FAF_*` variables are set. Removing them reverts to the legacy name-only flow (a safe rollback). Set secrets in your compose/stack config, never in the repo.

`IMPORT_PASSWORD` is no longer used - importer access is now a role granted in the site-admin console. If it is still set in your environment it is simply ignored.

### First site admin
With FAF login on, do this once after deploy: log in with FAF, open `/siteadmin`, and submit `ADMIN_PASSWORD`. That links your FAF account as a site admin. From then on, manage admins, directors, and other roles from the console; the password is only ever needed to (re-)link an account.

---

## Updating

Overwrite the changed files on GitHub (the web UI upload works; the folder structure in an update zip matches the repo), then restart the container - it re-clones on start. On FAF's cluster the upload alone is enough: it goes live by itself (see *On FAF's cluster* above). Update zips may include files under `lib/`; make sure those land in the repo's `lib/` folder, not the root.

If updates do not appear after a restart: the page and every older version of the scripts are served no-store, and the current scripts carry a new `?v=` after every start, but a reverse proxy in front (e.g. Nginx Proxy Manager) may cache CSS/JS itself. Turn OFF any "Cache Assets" option on the proxy host, then hard-refresh once (Ctrl+Shift+R). Favicons cache aggressively - reopen the tab if the icon looks stale.

---

## Development

No dependencies are needed to run the app. For editing there are optional dev-only tools (`typescript`, `@types/node`) declared in `package.json`; they never run in production (the container only clones and runs `node server.js`).

- Syntax check every source file: `npm run check`
- Type-check (JSDoc + `// @ts-check`, no emit): `npm run typecheck`

Type-checking is opt-in per file via a top-of-file `// @ts-check` comment; `lib/util.js` and `lib/bracket.js` are checked today, the larger modules are not yet annotated. There is no compile step - `@ts-check` catches bugs in the editor and CI without changing what runs.
