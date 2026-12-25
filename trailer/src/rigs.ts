import * as THREE from "three";
import { nearestCenterline, type RaceState, type Variant } from "@racing/shared";
import { DrivingCamera } from "../../client/src/game/driving-camera";
import { snapBehindCar } from "../../client/src/game/scene";
import { Hud } from "../../client/src/ui/hud";
import { formatMs } from "../../client/src/util";
import type { Lens, Shot } from "./film";
import { course, roadPoint, simulate, type Pose, type SimOptions, type Take } from "./sim";

export const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
export const { lerp, smoothstep, clamp } = THREE.MathUtils;
/** Eased 0..1 between two times. */
export const ease = (t: number, from: number, to: number) => smoothstep(t, from, to);

/** A point on the circuit: metres round it, metres right of the centre line, height. */
export const spot = (slug: string, metres: number, lane = 0, y = 0) => {
  const p = roadPoint(slug, metres, lane);
  return V(p.x, y, p.z);
};

/** A point carried along with a car: metres to its right, up and ahead. */
export function beside(pose: Pose, right: number, up: number, ahead: number): THREE.Vector3 {
  const s = Math.sin(pose.heading);
  const c = Math.cos(pose.heading);
  return V(pose.x + s * ahead - c * right, up, pose.z + c * ahead + s * right);
}

/** Hand-held drift: slow, smooth and never repeating within a shot. */
export function handheld(t: number, amount: number, seed = 0): THREE.Vector3 {
  const n = (a: number, b: number, c: number) =>
    Math.sin(t * a + seed) * 0.5 +
    Math.sin(t * b + seed * 2.3) * 0.3 +
    Math.sin(t * c + seed * 4.1) * 0.2;
  return V(n(2.1, 5.3, 11.7), n(1.7, 4.9, 13.1), n(2.6, 6.1, 10.3)).multiplyScalar(amount);
}

export function dolly(points: THREE.Vector3[]): (u: number) => THREE.Vector3 {
  const curve = new THREE.CatmullRomCurve3(points, false, "centripetal");
  return (u) => curve.getPoint(clamp(u, 0, 1));
}

const memo = new Map<string, Take[]>();
/** The same drive serves a shot's picture, its HUD and its sound. */
export function drive(id: string, options: SimOptions): Take[] {
  let takes = memo.get(id);
  if (!takes) memo.set(id, (takes = simulate(options)));
  return takes;
}

export interface Play {
  id: string;
  frames: number;
  preset?: "sunset" | "golden-hour" | "dusk" | "foggy-morning";
  sim: SimOptions;
  /** Which driver the player is. */
  me: number;
  /** Simulated seconds before the shot opens, so cars and camera are already settled. */
  preroll?: number;
  room: string;
  lapStart: number;
  lap?: number;
  laps?: number;
  best?: number;
  last?: number;
  /** Sim time of GO, when the shot shows the countdown. */
  goAt?: number;
  /** Progress at which the player finishes the race: lap toast, then a Gold Medal. */
  finish?: number;
  shot?: Partial<Shot>;
}

/** Real gameplay: the game's own chase camera, name tags and HUD. */
export function gameplay(play: Play): Shot {
  const preroll = play.preroll ?? 1;
  const slug = play.sim.track;
  const takes = () => drive(play.id, play.sim);
  const clock = (t: number) => t + preroll;
  return {
    id: play.id,
    frames: play.frames,
    world: { track: slug, preset: play.preset },
    samples: 20,
    shutter: 0.45,
    near: 0.5,
    shadow: 60,
    ...play.shot,
    setup(stage) {
      const cars = takes().map((take, i) => stage.cast(take, { label: i !== play.me, clock }));
      const me = takes()[play.me];
      const camera = new THREE.PerspectiveCamera(64, 16 / 9, 0.5, 2200);
      const rig = new DrivingCamera(camera);
      const first = me.at(0);
      snapBehindCar(camera, first.x, first.z, first.heading);
      const track: { p: THREE.Vector3; q: THREE.Quaternion; fov: number }[] = [];
      const steps = Math.ceil((preroll + play.frames / 60 + 0.1) * 120);
      for (let i = 0; i <= steps; i++) {
        const pose = me.at(i / 120);
        rig.update(pose.x, pose.z, pose.heading, pose.speed, 1 / 120);
        track.push({ p: camera.position.clone(), q: camera.quaternion.clone(), fov: camera.fov });
      }
      return (t) => {
        const poses = cars.map((place) => place(t));
        stage.subject.set(poses[play.me].x, 0, poses[play.me].z);
        const u = clamp(clock(t) * 120, 0, steps - 0.001);
        const i = Math.floor(u);
        const [a, b] = [track[i], track[i + 1]];
        return {
          eye: a.p.clone().lerp(b.p, u - i),
          aim: V(0, 0, 0),
          quaternion: a.q.clone().slerp(b.q, u - i),
          fov: lerp(a.fov, b.fov, u - i),
        };
      };
    },
    hud(host) {
      const { track, along, length } = course(slug);
      const nothing = () => undefined;
      const hud = new Hud(
        host,
        play.room,
        nothing,
        track.checkpoints.length,
        nothing,
        track,
        { start: nothing, cycle: nothing },
        nothing,
      );
      host.querySelector<HTMLElement>(".hud-actions")!.style.display = "none";
      // The HUD's map is drawn to a fixed window that Arrowhead, the largest circuit, runs out of.
      if (slug === "arrowhead") host.querySelector<HTMLElement>(".hud-map")!.style.display = "none";
      const gates = track.checkpoints.map(
        (c) => along[nearestCenterline(c.x, c.z, track.samples).index],
      );
      const cars = takes();
      const id = (i: number) => (i === play.me ? "me" : `car-${i}`);
      const laps = play.laps ?? 3;
      const lap = play.lap ?? 1;
      let finishedAt: number | null = null;
      return (t) => {
        const now = clock(t);
        const poses = cars.map((take) => take.at(now));
        const me = poses[play.me];
        const lapsAt = (i: number) =>
          play.goAt === undefined
            ? Math.floor(poses[i].progress / length) - Math.floor(cars[i].at(0).progress / length)
            : 0;
        const around = ((me.progress % length) + length) % length;
        const order = poses.map((p, i) => ({ p, i })).sort((a, b) => b.p.progress - a.p.progress);
        const goT = (play.goAt ?? -60) * 1000;
        const ran = play.goAt === undefined ? play.lapStart + now * 1000 : now * 1000 - goT;
        if (play.finish !== undefined && finishedAt === null && me.progress >= play.finish) {
          finishedAt = ran;
          hud.toast(`Lap ${lap} / ${formatMs(ran)}  Personal best!`);
          hud.awardMedal("gold", ran, ["police"]);
        }
        const race: RaceState = {
          format: "race",
          phase: now * 1000 < goT ? "countdown" : "racing",
          laps,
          goT,
          entrants: order.map(({ i }) => ({
            id: id(i),
            name: i === play.me ? "You" : (cars[i].driver.name ?? "Rival"),
            slot: i,
            laps: lap - 1 + lapsAt(i),
            status: i === play.me && finishedAt !== null ? "finished" : "racing",
            finishMs: i === play.me && finishedAt !== null ? 52_390 + finishedAt : undefined,
          })),
        };
        hud.setMyProgress({
          nextCheckpoint: Math.max(1, gates.filter((g) => g <= around).length) % gates.length,
          laps: lap - 1,
          lastLapMs: play.last ?? null,
          bestLapMs: play.best ?? null,
        } as Parameters<Hud["setMyProgress"]>[0]);
        hud.setRace(race, "me");
        hud.setRaceClock(now * 1000);
        hud.setSpeed(me.speed);
        hud.setPosition(me.x, me.z);
        hud.setRemotePositions(
          poses.flatMap((p, i) => (i === play.me ? [] : [{ id: id(i), x: p.x, z: p.z }])),
        );
        hud.setCurrentLap(ran > 0 ? (finishedAt === null ? ran : ran - finishedAt) : null);
      };
    },
  };
}

export type Look = (poses: Pose[], t: number) => Lens;
export interface Scene {
  id: string;
  frames: number;
  preset?: Play["preset"];
  sim: SimOptions;
  preroll?: number;
  /** Maps shot time to sim time; slow motion and ramps live here. */
  clock?: (t: number) => number;
  /** The camera, given every car's smoothed pose. */
  look: Look;
  smooth?: number;
  subject?: number;
  shot?: Partial<Shot>;
}

/** A cinematic shot of simulated cars. */
export function action(scene: Scene): Shot {
  const preroll = scene.preroll ?? 0.5;
  const clock = scene.clock ?? ((t: number) => t + preroll);
  return {
    id: scene.id,
    frames: scene.frames,
    world: { track: scene.sim.track, preset: scene.preset },
    samples: 20,
    ...scene.shot,
    setup(stage) {
      const takes = drive(scene.id, scene.sim);
      const cars = takes.map((take) => stage.cast(take, { clock }));
      const steady = takes.map((take) => take.smooth(scene.smooth ?? 0.25));
      return (t) => {
        for (const place of cars) place(t);
        const poses = steady.map((take) => take.at(clock(t)));
        const s = poses[scene.subject ?? 0];
        stage.subject.set(s.x, 0, s.z);
        return scene.look(poses, t);
      };
    },
  };
}

export const field: { variant: Variant; name: string }[] = [
  { variant: "race", name: "Nova" },
  { variant: "race-future", name: "Kestrel" },
  { variant: "sedan-sports", name: "Juno" },
  { variant: "hatchback-sports", name: "Blaze" },
  { variant: "police", name: "Sheriff" },
  { variant: "taxi", name: "Cabbie" },
];
