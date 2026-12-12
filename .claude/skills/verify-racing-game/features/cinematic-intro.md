# Cinematic intro

The game opens above Sunset Ridge Circuit and flies down to the driver's car. At the grid the driver can start immediately or open the Garage to customize a race.

## Sub-features

- `intro-flight` flies over the circuit, settles behind the car and waits for a choice without entering a Room.
- `quick-drive` starts a Medium Room on Sunset Ridge Circuit from the grid.
- `intro-skip` skips the flight and offers the same choices in portrait.
- `intro-reduced` opens the Garage directly when the system requests reduced motion.

## How to get to it (user POV)

- Open the game and let the camera land, or select `Skip intro` (Space, Enter or Escape).
- Choose `Drive now` (Space or Enter) to drive. Choose `Garage` (Escape) to browse cars and circuits.
- With reduced motion enabled, open the game to start in the Garage.

## Driving it with verify.sh

Preconditions: a healthy slot and a fresh browser with motion enabled for the first two visits.

Run `scripts/verify.sh run garage-and-circuits` on the real build.

- **Flight** (`intro-flight`). Load `/`, wait for `Skip intro` and let the camera land. Expect `Drive now` and `Garage` with no `joined` message. See `00-flight.png` and `00-grid.png`.
- **Drive** (`quick-drive`). Click `Drive now`, check the Track and Difficulty in `joined`, confirm the Room in Postgres and hold W until the speed exceeds 10 km/h. See `00-driving.png`. Leave the Room.
- **Skip** (`intro-skip`). Reload at 390 × 844, press `Skip intro`, then `Garage`. See `00-portrait.png` and `00-mobile-garage.png`.
- **Reduced motion** (`intro-reduced`). Enable reduced motion and reload. Expect `Select car` without making an intro choice. See `01-garage.png`.

## Gotchas

- The other journeys use reduced motion by default. They cannot prove the flight.
- The Garage can be visible under the loading screen while its controls are inert.
- An offline driver can enter the Garage. Quick driving needs a live server connection.
