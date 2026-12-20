# Race Formats, Completion and Winners

## The limitation that shapes everything

The timer has **one laser beam and one digital receiver**. A crossing tells us *that* something broke the beam and *when*, but not *which* car it was. Two cars crossing within the debounce time read as one crossing. Two cars a few seconds apart read as two laps of one car, and the second one may be rejected by the minimum-lap rule. **No setting can fix this.** Identifying cars needs extra hardware (per-car IR transponders, RFID, a camera, or one beam per lane).

So the system does **not** run multi-car races on one beam. It runs **heats**: one car on track per heat, each heat timed separately, and heats of the same race compared afterwards. For autonomous-vehicle testing, where one car runs at a time, this matches how the track is used today. Whether it matches what Bryan wants for competitions is an open question (below).

## Supported formats

A race is a **name** plus a **format**. Each heat is a session started with that race selected (Timing view → *Race heat*).

| Format | Heat finishes on… | Ranking |
|---|---|---|
| **N laps** (`race_laps`) | the crossing that completes lap N | lowest total time for N laps |
| **Time limit** (`race_ms`) | the first lap completed **at or after** the limit (the "finish the lap you're on" rule) | most laps, then lowest total time |
| **N laps or time limit** | whichever happens first | most laps, then lowest total time |
| **Open** (no race) | Stop pressed | best single lap |

* **Total time** runs from the first crossing (the start, as in a rolling start) to the finishing crossing, and is the sum of device-measured laps. Lap 1 is the start crossing to the next crossing.
* A heat **without** a finish (stopped early, interrupted, crashed) is listed as **DNF** and is not ranked.
* **Ties**: identical totals, to the timer's resolution (1 µs ESP32, 4 µs UNO), share a position, and both are winners.
* Heats are grouped by race name (ignoring case and surrounding spaces) **and** format. "Final, 5 laps" and "Final, 10 laps" are different races.

## Where the finish is decided

| Timer | Finish detection |
|---|---|
| **ESP32** | On the device (`lib/LapCore/src/RaceCore.cpp`) at the finishing crossing's interrupt timestamp. The device sends `finish` and then stops the session itself, so later crossings are not counted, even if no dashboard is connected at that moment. |
| **UNO** (fallback) | In the dashboard, using the same rule (`dashboard/src/race/race.ts → detectFinish`) on the device's lap times. The dashboard then sends `stop`. Lap times are equally precise. Crossings between the finish and the stop arriving are ignored in the result. |

Both implementations are tested against the same cases (`firmware/test/test_racecore`, `dashboard/tests/race.test.ts`).

Results appear in **History** (standings table under the selected heat). History is kept in the browser that recorded the heats, so run all heats of a race from the same browser, or export CSVs.

## Questions for Bryan (format not yet confirmed)

Defaults were chosen so the work could proceed. Each one can be changed without touching the timing code.

1. **Is one car per heat acceptable** for competition use? If several cars must run together, we need per-car identification hardware. Which approach, and is there budget?
2. **Race type**: fixed number of laps, fixed time, or either? Default lap count is 5 and there is no default time limit.
3. **Start**: rolling start (the clock starts at the first crossing; implemented), or a standing start from a signal (would need a start command/button and a defined reaction-time rule)?
4. **Time-limit rule**: after time expires, does the heat end on the next crossing (implemented), or does the lap in progress not count?
5. **Winner**: lowest total time (implemented), or best single lap, or best N-lap average?
6. **Ties**: is a shared position fine, or should best lap break the tie?
7. **Minimum lap time** per race (anti-cut / anti-double-trigger), currently 3000 ms by default. Should a race lock this value so all heats use the same setting?
8. **Penalties / DNF**: should officials be able to add time penalties or disqualify a heat on the website? (Not implemented.)
