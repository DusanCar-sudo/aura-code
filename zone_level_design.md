# zone_level_design.md — Solaris City Zone Map (Z1–Z13)

**Swarm role:** zone-level-designer  
**Swarm:** Solaris City Rogue Smuggler Story  
**Status:** complete (asset inventory verified against /mnt/data/Downloads/)  
**Protagonist:** Rogue Smuggler / Night-Runner  
**Structure:** Hybrid (5-chapter main story + repeatable smuggler contracts)  
**Central mystery:** pending (lore-architect to frame — design below is mystery-agnostic)

---

## 1. Design intent

Solaris City is split vertically: the lower streets run on **ground cars** below corporate radar, while the elite Spires and offshore Citadel are reached by **stolen Spinners in the sky-lanes**. Each zone Z1–Z13 is mapped to a downloaded GLB asset and assigned a traversal mode (ground-car street, sky-lane, interior, ruin, or offshore approach) plus a gameplay/story role.

The Night-Runner moves **up** the city through the main story (Hyena Underbelly Z7 → Quarantine Z8 → Loft 17 Z10 → Spire Core Z4–Z6 → offshore Citadel Z12) and **across** the city on repeatable contracts (radar-evasion street drives, rooftop Spinner drops, night-train pickups).

---

## 2. Asset inventory (verified in /mnt/data/Downloads/)

| Asset | Size | Role in zone map |
|---|---|---|
| `futuristic_city.glb` | 12M | Old Sector ground-car streets (Z2, Z3, Z9); Citadel approach city-side (Z12) |
| `train_night_scene.glb` | 65M | Night Train Station / transit hub (Z13) |
| `astro_city_building_1.glb` | 5.2M | Spire Core towers (Z4–Z6) |
| `simple_control_panel.glb` | 1.5M | Spire Core summit control room / Citadel interface (Z6) |
| `free_loft_17_interior_floors_view_of_the_city..glb` | 13M | Loft 17 safehouse interior (Z10) |
| `ocean_wave_-__wmaya.glb` | 25M | Offshore water / Citadel approaches (Z12) |
| `abandoned_city_street_for_games.glb` | 14M | Hyena Underbelly street (Z7) and Quarantine ruin (Z8) |
| `ccity_building_set_1.glb` | 14M | Extra building detail for Spire/Loft exteriors |
| `city.glb` / `city (2).glb` / `cyberpunk_city.glb` | 27M/36M/… | Alternate city variants / overflow |
| `free_sci-fi_vehicle_022/027/031*.glb` | ~6M each | Ground cars and Spinners (player + NPC vehicles) |
| `sci-fi_corridor.glb` | — | Interior connector corridors |
| `scifi_motorcycle_project_mx.glb` | 37M | Optional street bike |

Three downloads still in flight (`Unconfirmed *.crdownload`) — not required for Z1–Z13; treat as bonus.

> Note: the Sketchfab API token is stored in `/home/dusan/.aura/sketchfab_token` (chmod 600, never in git). No secrets are logged here.

---

## 3. Zone map Z1–Z13

### Z1 — Harbor Docks (entry zone)
- **Asset:** `futuristic_city.glb` + `ocean_wave_-__wmaya.glb`
- **Traversal:** ground-car street (dock roads) → sky-lane (Spinner takeoff)
- **Role:** Player entry point; first ground-car tutorial run; smuggler drop-off/pick-up at the pier.
- **Story beat:** Night-Runner's home base; first contract hand-off.
- **Connections:** Z2 (inland), Z12 (offshore Citadel approach by water/Spinner).

### Z2 — Old Sector East
- **Asset:** `futuristic_city.glb`
- **Traversal:** ground-car streets (normal citizens, below corporate radar)
- **Role:** Dense residential/commercial lower sector; repeatable radar-evasion street drives.
- **Story beat:** Routine smuggling runs; establishing the ground-car vs. Spinner class split.
- **Connections:** Z1, Z3.

### Z3 — Old Sector West / industrial
- **Asset:** `futuristic_city.glb` + `ccity_building_set_1.glb`
- **Traversal:** ground-car streets
- **Role:** Industrial lower sector; warehouse contract drops; chop-shop for ground-car upgrades.
- **Story beat:** Gear unlocks (vehicle mods) between chapters.
- **Connections:** Z2, Z9.

### Z4 — Spire Core Lower
- **Asset:** `astro_city_building_1.glb`
- **Traversal:** sky-lanes (stolen Spinners); ground-car access restricted
- **Role:** Elite lower spire; corporate radar active; first sky-lane incursion.
- **Story beat:** Main story Ch4 approach; high-heat Spinner flight.
- **Connections:** Z5 (up), Z7 (underbelly drop below).

### Z5 — Spire Core Mid
- **Asset:** `astro_city_building_1.glb`
- **Traversal:** sky-lanes
- **Role:** Elite mid spire; security checkpoints; rooftop Spinner drop zones.
- **Story beat:** Ch4 infiltration; contract rooftop Spinner drops.
- **Connections:** Z4, Z6.

### Z6 — Spire Core Summit (control room)
- **Asset:** `astro_city_building_1.glb` + `simple_control_panel.glb`
- **Traversal:** sky-lanes → interior (control panel)
- **Role:** Elite summit; the Citadel's onshore control nexus; `simple_control_panel.glb` is the interactive interface.
- **Story beat:** Ch4 climax — accessing the control panel; stolen cargo revealed.
- **Connections:** Z5, Z12 (offshore uplink).

### Z7 — Hyena Underbelly
- **Asset:** `abandoned_city_street_for_games.glb`
- **Traversal:** ground-car streets + rooftop Spinner drops
- **Role:** Black-market undercity; rebel/smuggler hub; contract pickup point.
- **Story beat:** Main story Ch1 start; Night-Runner's turf; memory/goods black market.
- **Connections:** Z8 (Quarantine), Z4 (Spire drop below), Z10 (Loft 17 safehouse).

### Z8 — Quarantine ruin
- **Asset:** `abandoned_city_street_for_games.glb` (ruin dressing)
- **Traversal:** ground-car streets (cordoned, ruined)
- **Role:** Ruined, quarantined zone; the black-box key is smuggled out of here.
- **Story beat:** Main story Ch2; the central mystery object is recovered here.
- **Connections:** Z7, Z10.

### Z9 — Old Sector South / residential
- **Asset:** `futuristic_city.glb`
- **Traversal:** ground-car streets
- **Role:** Residential lower sector; normal citizens; low-heat repeatable street drives.
- **Story beat:** Safe contract runs; civilian contrast to the Spires.
- **Connections:** Z3, Z1.

### Z10 — Loft 17 (safehouse)
- **Asset:** `free_loft_17_interior_floors_view_of_the_city..glb`
- **Traversal:** interior (floors with city view)
- **Role:** Night-Runner's safehouse; planning between chapters; cargo stash.
- **Story beat:** Main story Ch3; inter-chapter hub; view of Spire Core and Citadel from the loft windows.
- **Connections:** Z8 (Quarantine), Z7 (Underbelly), Z13 (night train).

### Z11 — Sky-lane transit corridor
- **Asset:** `sci-fi_corridor.glb` + `train_night_scene.glb` (elevated)
- **Traversal:** sky-lanes (elevated Spinner corridor)
- **Role:** Elevated transit between sectors; Spinner-only; corporate-patrolled sky-lane.
- **Story beat:** Contract Spinner drops; transit between Loft 17 and Spire Core.
- **Connections:** Z10, Z4, Z13.

### Z12 — Offshore Citadel approaches
- **Asset:** `ocean_wave_-__wmaya.glb` + `futuristic_city.glb` (city-side approach)
- **Traversal:** offshore approach (water/Spinner); sky-lane final approach
- **Role:** The offshore Citadel (Z12 proper); elite stronghold; final chapter destination.
- **Story beat:** Main story Ch5 — the Citadel's secret (sky-shield / memory core / ark, per mystery choice).
- **Connections:** Z6 (onshore uplink), Z1 (docks), Z13 (night train supply).

### Z13 — Night Train Station
- **Asset:** `train_night_scene.glb`
- **Traversal:** night-train platform + ground-car feeder streets
- **Role:** Night-train pickups/drop-offs; repeatable night-train contracts; transit hub.
- **Story beat:** Contract night-train runs; moving cargo/people between sectors under cover of night.
- **Connections:** Z10 (Loft 17), Z12 (Citadel supply), Z1 (docks).

---

## 4. Asset → zone assignment summary

| Zone | Name | Primary asset | Traversal | Story role |
|---|---|---|---|---|
| Z1 | Harbor Docks | futuristic_city.glb + ocean_wave | ground-car → sky-lane | Entry / tutorial |
| Z2 | Old Sector East | futuristic_city.glb | ground-car streets | Radar-evasion drives |
| Z3 | Old Sector West | futuristic_city.glb + ccity_building_set_1 | ground-car streets | Gear / chop-shop |
| Z4 | Spire Core Lower | astro_city_building_1.glb | sky-lanes | Ch4 approach |
| Z5 | Spire Core Mid | astro_city_building_1.glb | sky-lanes | Rooftop Spinner drops |
| Z6 | Spire Core Summit | astro_city_building_1.glb + simple_control_panel.glb | sky-lanes → interior | Control panel / Ch4 climax |
| Z7 | Hyena Underbelly | abandoned_city_street_for_games.glb | ground-car + rooftop Spinner | Ch1 start / hub |
| Z8 | Quarantine ruin | abandoned_city_street_for_games.glb | ground-car streets (ruin) | Ch2 / black-box key |
| Z9 | Old Sector South | futuristic_city.glb | ground-car streets | Low-heat contracts |
| Z10 | Loft 17 | free_loft_17_interior_floors_view_of_the_city..glb | interior | Ch3 / safehouse hub |
| Z11 | Sky-lane corridor | sci-fi_corridor.glb + train_night_scene | sky-lanes | Spinner transit |
| Z12 | Offshore Citadel | ocean_wave_-__wmaya.glb + futuristic_city.glb | offshore → sky-lane | Ch5 / Citadel secret |
| Z13 | Night Train Station | train_night_scene.glb | night-train + ground-car | Night-train contracts |

---

## 5. Ground-car vs. Spinner split (per the Rogue Smuggler persona)

- **Ground cars:** Z1 (dock roads), Z2, Z3, Z7, Z8, Z9, Z13 (feeder streets) — below corporate radar, repeatable street-drive contracts.
- **Sky-lanes / Spinners:** Z4, Z5, Z6, Z11, Z12 (final approach) — elite airspace, high corporate heat, stolen Spinners.
- **Interior:** Z6 (control panel), Z10 (Loft 17 safehouse).
- **Offshore/water:** Z12 approaches, Z1 docks.

---

## 6. Notes for the swarm

- **Mystery pending:** lore-architect has not yet selected the central mystery (Sun & Air Monopoly / Memory Black Market / Final Ark). This zone design is intentionally mystery-agnostic; Z6's `simple_control_panel.glb` and Z8's Quarantine ruin work for all three options.
- **Vehicle assets:** `free_sci-fi_vehicle_022/027/031*.glb` and `scifi_motorcycle_project_mx.glb` are available for the Night-Runner's ground car and stolen Spinners; contract-designer should reference these for payouts/gear unlocks.
- **Still downloading:** three `Unconfirmed *.crdownload` files — not needed for Z1–Z13; ignore unless a later zone needs them.
- **Consistency check for narrative-verifier:** zone numbers match story_bible (Z7 Underbelly, Z8 Quarantine, Z10 Loft 17, Z4–Z6 Spire Core, Z12 Citadel, Z2/Z3/Z9 Old Sectors). No zone is assigned two conflicting primary assets.

---

**Next:** hand off to @narrative-verifier for cross-check against story_bible.md, main_story.md, and smuggler_contracts.md. Posted to the shared swarm board.
