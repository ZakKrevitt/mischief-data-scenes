# DESIGN.md

## Scene page (`src/app/page.html`)

- Mode: Experience. The loop is the page; the interface recedes to one caption line under it.
- Direction: "quiet window". A near-black warm slate surround (#15171b) so any photo and any weather reads, warm off-white type (#f2eee6), one muted tone (#b9b3a7) for the status line, a soft gold (#e8c27a) only for focus and selection.
- Intensity: low. One motion moment: the loop fades in over the photo when it is ready (900 ms, exponential ease-out). With reduced motion, the loop does not autoplay and shows controls.
- Type: the system UI face (San Francisco, Segoe UI, Roboto) at 400, 500 and 600, with no web font to load. City name 22 px semibold, the weather in tabular figures.
- Layout: the 16:9 frame is as large as the window allows above the caption. On phones it runs edge to edge with the caption below.
- States: loading, making (photo plus a status line), ready (loop), still (no loop and no queue), failed, weather unavailable. The page checks back every 15 s while a loop is being made, otherwise every 10 minutes.

## Admin page (`src/app/admin.html`)

- Mode: Operate. Same palette and type as the scene page. A total, a coverage table and a clip table with tabular figures; failures in a warm red (#ff8a73) with their error under the state.
