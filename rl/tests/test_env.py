"""Behavioural tests for TimeTrialEnv through its reset/step contract."""

import math
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from env import (
    TimeTrialEnv,
    OBS_DIM,
    LOOKAHEADS,
    AVG_ARC_LENGTH,
    _STUCK_THRESHOLD,
    _REVERSE_WINDOW,
    WALL_PENALTY_COEF,
)
from physics import (
    PhysicsState,
    TRACK_SAMPLES,
    STORMHAVEN_SAMPLES,
    TRACK_DIVISIONS,
    WALL_DIST,
    spawn_at_sample,
)



class TestObservation:
    def test_shape_and_dtype(self):
        env = TimeTrialEnv()
        obs, _ = env.reset(seed=0)
        assert obs.shape == (OBS_DIM,)
        assert obs.dtype == np.float32

    def test_all_finite(self):
        env = TimeTrialEnv()
        obs, _ = env.reset(seed=42)
        assert np.all(np.isfinite(obs))

    def test_clipped_to_observation_space(self):
        env = TimeTrialEnv()
        obs, _ = env.reset(seed=42)
        assert np.all(obs >= -3.0) and np.all(obs <= 3.0)

    def test_lookahead_count(self):
        """obs[3:] contains exactly len(LOOKAHEADS) curvature values."""
        env = TimeTrialEnv()
        obs, _ = env.reset(seed=0)
        assert obs[3:].shape == (len(LOOKAHEADS),)

    def test_lateral_near_zero_at_centered_spawn(self):
        """obs[0] ≈ 0 when spawned with zero lateral offset."""
        env = TimeTrialEnv(eval_mode=True)
        obs, _ = env.reset()
        assert abs(obs[0]) < 0.05, f"Expected ~0 lateral at centred spawn, got {obs[0]}"

    def test_lateral_positive_left_of_track(self):
        """Spawning left of track direction yields positive obs[0]."""
        env = TimeTrialEnv()
        env.reset(seed=0)
        env._state = spawn_at_sample(0, +3.0)  # 3 m to the left
        obs = env._compute_obs()
        assert obs[0] > 0, f"Expected positive lateral (left), got {obs[0]}"

    def test_lateral_negative_right_of_track(self):
        """Spawning right of track direction yields negative obs[0]."""
        env = TimeTrialEnv()
        env.reset(seed=0)
        env._state = spawn_at_sample(0, -3.0)  # 3 m to the right
        obs = env._compute_obs()
        assert obs[0] < 0, f"Expected negative lateral (right), got {obs[0]}"

    def test_heading_error_near_zero_when_aligned(self):
        """obs[1] ≈ 0 when the car heading matches the track direction."""
        env = TimeTrialEnv(eval_mode=True)
        obs, _ = env.reset()
        assert abs(obs[1]) < 0.05, f"Expected ~0 heading error at spawn, got {obs[1]}"

    def test_obs_after_step_finite_and_bounded(self):
        env = TimeTrialEnv()
        obs, _ = env.reset(seed=7)
        for _ in range(60):
            obs, _, terminated, truncated, _ = env.step(
                np.array([0.5, 0.8], dtype=np.float32)
            )
            assert np.all(np.isfinite(obs))
            assert np.all(obs >= -3.0) and np.all(obs <= 3.0)
            if terminated or truncated:
                break



class TestReward:
    def test_forward_throttle_yields_positive_cumulative_reward(self):
        """Full throttle forward with no steer produces net positive reward in first 100 steps.

        The spawn is on the bottom straight; the car reaches the first corner after
        ~150 steps so the first 100 steps are clean on-track progress.
        """
        env = TimeTrialEnv(eval_mode=True)
        env.reset()
        total = 0.0
        for _ in range(100):
            _, reward, terminated, truncated, _ = env.step(
                np.array([0.0, 1.0], dtype=np.float32)
            )
            total += reward
            if terminated or truncated:
                break
        assert total > 0.0, f"Expected positive cumulative reward in first 100 steps, got {total:.3f}"

    def test_reward_equals_progress_minus_penalties(self):
        """For a single step, reward = progress + wall_penalty + offtrack_penalty."""
        env = TimeTrialEnv(eval_mode=True)
        env.reset()
        # Build speed first so a step advances the index
        for _ in range(120):
            env.step(np.array([0.0, 1.0], dtype=np.float32))

        prev_index = env._state.center_index
        approach_speed = env._state.speed  # pre-step speed drives the wall penalty
        _, reward, _, _, info = env.step(np.array([0.0, 1.0], dtype=np.float32))

        new_index = info["center_index"]
        delta = (new_index - prev_index) % TRACK_DIVISIONS
        if delta > TRACK_DIVISIONS // 2:
            delta -= TRACK_DIVISIONS
        expected_progress = delta * AVG_ARC_LENGTH
        wall_penalty = (
            -WALL_PENALTY_COEF * approach_speed * approach_speed
            if info["touching_wall"] else 0.0
        )
        offtrack_penalty = -0.5 if not info["on_track"] else 0.0
        expected_reward = expected_progress + wall_penalty + offtrack_penalty

        assert abs(reward - expected_reward) < 1e-5, (
            f"reward {reward:.6f} != expected {expected_reward:.6f}"
        )

    @pytest.mark.parametrize("wall", [False, True])
    def test_penalty_at_first_contact(self, wall):
        env = TimeTrialEnv(eval_mode=True)
        env.reset()
        for _ in range(200):
            before = env._state
            _, reward, _, _, info = env.step([-1.0, 0.5])
            if info["on_track"] or bool(info["touching_wall"]) != wall:
                continue
            delta = (info["center_index"] - before.center_index) % TRACK_DIVISIONS
            assert delta < TRACK_DIVISIONS // 2
            cost = 0.5
            if wall:
                assert not before.touching_wall and before.speed > 0
                cost += 0.0005 * before.speed ** 2
            else:
                assert before.on_track and delta > 0
            assert reward == pytest.approx(delta * AVG_ARC_LENGTH - cost)
            return
        pytest.fail("did not reach the expected surface")


class TestLineReward:
    @pytest.mark.parametrize("sigma", [0, -1, math.nan, math.inf])
    def test_enabled_bonus_requires_valid_width(self, sigma):
        with pytest.raises(ValueError, match="sigma"):
            TimeTrialEnv(line_reward_coef=1, line_reward_sigma=sigma)
        assert TimeTrialEnv(line_reward_sigma=sigma)._line_target is None

    @pytest.mark.parametrize("coef", [math.nan, math.inf, -math.inf])
    def test_nonfinite_coefficient(self, coef):
        with pytest.raises(ValueError, match="coef"):
            TimeTrialEnv(line_reward_coef=coef)

    def test_tiny_width_on_target_is_finite(self):
        env = TimeTrialEnv(eval_mode=True, line_reward_coef=1, line_reward_sigma=1e-200)
        env.reset()
        assert env.step([0, 0])[1] == 1

    def test_default_coef_leaves_reward_untouched(self):
        """With the default (coef=0) no line target is loaded and reward is unchanged."""
        env = TimeTrialEnv(eval_mode=True)
        assert env._line_target is None
        assert env.line_reward_coef == 0.0

        env.reset()
        for _ in range(120):
            env.step(np.array([0.0, 1.0], dtype=np.float32))

        prev_index = env._state.center_index
        approach_speed = env._state.speed
        _, reward, _, _, info = env.step(np.array([0.0, 1.0], dtype=np.float32))

        delta = (info["center_index"] - prev_index) % TRACK_DIVISIONS
        if delta > TRACK_DIVISIONS // 2:
            delta -= TRACK_DIVISIONS
        expected = delta * AVG_ARC_LENGTH
        expected += (
            -WALL_PENALTY_COEF * approach_speed * approach_speed
            if info["touching_wall"] else 0.0
        )
        expected += -0.5 if not info["on_track"] else 0.0
        assert abs(reward - expected) < 1e-5

    def test_positive_coef_loads_target_and_rewards_line_proximity(self):
        """With coef>0 the reward equals base + coef·exp(-(err/σ)²), a bounded bonus."""
        coef = 0.3
        sigma = 3.0
        env = TimeTrialEnv(
            eval_mode=True, line_reward_coef=coef, line_reward_sigma=sigma
        )
        assert env._line_target is not None
        assert env._line_target.shape[0] == TRACK_DIVISIONS

        env.reset()
        for _ in range(120):
            env.step(np.array([0.0, 1.0], dtype=np.float32))

        prev_index = env._state.center_index
        approach_speed = env._state.speed
        _, reward, _, _, info = env.step(np.array([0.3, 1.0], dtype=np.float32))

        delta = (info["center_index"] - prev_index) % TRACK_DIVISIONS
        if delta > TRACK_DIVISIONS // 2:
            delta -= TRACK_DIVISIONS
        base = delta * AVG_ARC_LENGTH
        base += (
            -WALL_PENALTY_COEF * approach_speed * approach_speed
            if info["touching_wall"] else 0.0
        )
        base += -0.5 if not info["on_track"] else 0.0

        # Recompute the signed lateral (metres) with the same convention as env
        idx = env._state.center_index
        s = TRACK_SAMPLES[idx]
        dx = env._state.x - s["x"]
        dz = env._state.z - s["z"]
        lateral_m = s["dirX"] * dz - s["dirZ"] * dx
        error = lateral_m - env._line_target[idx]
        expected = base + coef * math.exp(-(error * error) / (sigma * sigma))

        assert abs(reward - expected) < 1e-5
        # The bonus is non-negative and bounded by coef
        assert base - 1e-9 <= reward <= base + coef + 1e-9



class TestTermination:
    def test_truncation_at_max_steps(self):
        """Episode truncates after max_steps."""
        env = TimeTrialEnv(max_steps=30)
        env.reset(seed=0)
        step_count = 0
        for _ in range(50):
            _, _, terminated, truncated, _ = env.step(
                np.array([0.0, 0.0], dtype=np.float32)
            )
            step_count += 1
            if terminated or truncated:
                break
        # Should have ended exactly at max_steps
        assert step_count == 30
        assert truncated

    def test_stuck_at_wall_terminates(self):
        """Car touching wall for ≥ _STUCK_THRESHOLD steps terminates."""
        env = TimeTrialEnv(eval_mode=True, max_steps=5000)
        env.reset()

        # Place car pinned at the wall so each step keeps touching_wall=True
        s = env._samples[0]
        nx = -s["dirZ"]
        nz = s["dirX"]
        env._state = PhysicsState(
            x=s["x"] + nx * WALL_DIST,
            z=s["z"] + nz * WALL_DIST,
            heading=math.atan2(s["dirX"], s["dirZ"]),
            speed=0.5,
            on_track=False,
            center_index=0,
            touching_wall=True,
        )
        env._stuck_steps = 0

        terminated = False
        for _ in range(_STUCK_THRESHOLD + 10):
            _, _, terminated, truncated, _ = env.step(
                np.array([0.0, 0.0], dtype=np.float32)
            )
            if terminated:
                break

        assert terminated, "Expected termination after wall-contact threshold"

    def test_sustained_reverse_terminates(self):
        """Sustained backward movement terminates via the progress window."""
        env = TimeTrialEnv(eval_mode=True, max_steps=5000)
        env.reset()
        # Place car with negative speed (physical reverse) so it moves backward on track.
        # speed=-14 at forward heading → x decreases → center_index decreases.
        s = env._samples[env._spawn_sample]
        env._state = PhysicsState(
            x=s["x"],
            z=s["z"],
            heading=math.atan2(s["dirX"], s["dirZ"]),
            speed=-14.0,   # max reverse speed, forward heading → backward track progress
            on_track=True,
            center_index=env._spawn_sample,
            touching_wall=False,
        )
        env._progress_window.clear()

        terminated = False
        # Give enough steps to fill the window and accumulate net backward progress
        for _ in range(_REVERSE_WINDOW + 30):
            _, _, terminated, truncated, _ = env.step(
                np.array([0.0, -1.0], dtype=np.float32)  # full brake: keeps speed at -14
            )
            if terminated or truncated:
                break

        assert terminated, "Expected termination after sustained reverse"



class TestReset:
    def test_eval_mode_spawns_at_fixed_sample(self):
        """eval_mode=True always starts from _spawn_sample with zero lateral."""
        env = TimeTrialEnv(eval_mode=True)
        for seed in (0, 1, 42):
            env.reset(seed=seed)
            assert env._state.center_index == env._spawn_sample
            # Heading should match track direction at spawn
            s = env._samples[env._spawn_sample]
            expected_heading = math.atan2(s["dirX"], s["dirZ"])
            assert abs(env._state.heading - expected_heading) < 1e-9

    def test_training_mode_gives_varied_positions(self):
        """Training resets spread across different track positions."""
        env = TimeTrialEnv(eval_mode=False)
        indices = set()
        for seed in range(20):
            env.reset(seed=seed)
            indices.add(env._state.center_index)
        assert len(indices) > 5, "Expected varied start positions; got few distinct ones"

    def test_reset_clears_counters(self):
        """Counters are zeroed on reset."""
        env = TimeTrialEnv()
        env.reset(seed=0)
        env._step_count = 10
        env._total_progress = 12.0
        env._stuck_steps = 50
        env._progress_window.extend([1, -2, -3])
        env.reset(seed=1)
        assert env._stuck_steps == 0
        assert len(env._progress_window) == 0
        assert env._total_progress == 0.0
        assert env._step_count == 0

    def test_obs_and_info_consistent_after_reset(self):
        """Observation returned by reset is identical to one computed from initial state."""
        env = TimeTrialEnv(eval_mode=True)
        obs, info = env.reset()
        obs2 = env._compute_obs()
        np.testing.assert_array_equal(obs, obs2)



class TestActions:
    def test_positive_longitudinal_is_throttle(self):
        """action=[0, 1] (full throttle) should accelerate the car."""
        env = TimeTrialEnv(eval_mode=True)
        env.reset()
        for _ in range(60):
            _, _, terminated, truncated, info = env.step(
                np.array([0.0, 1.0], dtype=np.float32)
            )
            if terminated or truncated:
                break
        assert info["speed"] > 0, "Expected positive speed after throttle"

    def test_negative_longitudinal_is_brake(self):
        """action=[0, -1] (full brake) from speed should reduce speed to 0."""
        env = TimeTrialEnv(eval_mode=True)
        env.reset()
        # Build speed
        for _ in range(120):
            env.step(np.array([0.0, 1.0], dtype=np.float32))
        # Now brake hard
        for _ in range(120):
            _, _, _, _, info = env.step(np.array([0.0, -1.0], dtype=np.float32))
        # Speed should be near zero or slightly negative (reverse)
        assert info["speed"] <= 1.0, f"Expected low speed after braking, got {info['speed']:.2f}"



class TestTrackParameterization:
    """Verify the env can be constructed on any registered Track."""

    def test_default_track_is_sunset_ridge(self):
        env = TimeTrialEnv()
        assert env.track == "sunset-ridge"
        assert env._samples is TRACK_SAMPLES

    def test_stormhaven_track_uses_stormhaven_geometry(self):
        env = TimeTrialEnv(track="stormhaven")
        assert env.track == "stormhaven"
        assert env._samples is STORMHAVEN_SAMPLES

    def test_stormhaven_has_same_divisions_as_sunset_ridge(self):
        sr = TimeTrialEnv(track="sunset-ridge")
        sh = TimeTrialEnv(track="stormhaven")
        assert sr._track_divisions == sh._track_divisions == TRACK_DIVISIONS

    def test_stormhaven_eval_spawn_position_matches_its_geometry(self):
        """Spawn on Stormhaven lands at that track's spawn sample, not Sunset Ridge's."""
        env = TimeTrialEnv(track="stormhaven", eval_mode=True)
        env.reset(seed=0)
        spawn_idx = env._spawn_sample
        expected = STORMHAVEN_SAMPLES[spawn_idx]
        assert abs(env._state.x - expected["x"]) < 0.1
        assert abs(env._state.z - expected["z"]) < 0.1

    def test_stormhaven_spawn_differs_from_sunset_ridge_spawn(self):
        """The two tracks have different spawn coordinates."""
        sr = TimeTrialEnv(track="sunset-ridge", eval_mode=True)
        sh = TimeTrialEnv(track="stormhaven", eval_mode=True)
        sr.reset()
        sh.reset()
        assert sr._state.x != sh._state.x or sr._state.z != sh._state.z

    def test_stormhaven_obs_valid_after_reset(self):
        env = TimeTrialEnv(track="stormhaven", eval_mode=True)
        obs, _ = env.reset()
        assert obs.shape == (OBS_DIM,)
        assert obs.dtype == np.float32
        assert np.all(np.isfinite(obs))
        assert np.all(obs >= -3.0) and np.all(obs <= 3.0)

    def test_stormhaven_obs_valid_after_steps(self):
        env = TimeTrialEnv(track="stormhaven", eval_mode=True)
        env.reset()
        for _ in range(60):
            obs, _, terminated, truncated, _ = env.step(
                np.array([0.0, 1.0], dtype=np.float32)
            )
            assert np.all(np.isfinite(obs))
            assert np.all(obs >= -3.0) and np.all(obs <= 3.0)
            if terminated or truncated:
                break

    def test_difficulty_still_works_on_stormhaven(self):
        """Difficulty parameterization is orthogonal to track selection."""
        for difficulty in ("easy", "medium", "hard"):
            env = TimeTrialEnv(track="stormhaven", difficulty=difficulty, eval_mode=True)
            obs, _ = env.reset()
            assert np.all(np.isfinite(obs)), f"Non-finite obs on stormhaven/{difficulty}"
            for _ in range(12):
                env.step([0, 1])
                assert env._state.on_track
            expected = {"easy": 7.557, "medium": 12.874, "hard": 15.810}
            assert env._state.speed == pytest.approx(expected[difficulty], abs=0.001)

    def test_unknown_track_raises(self):
        with pytest.raises(ValueError, match="Unknown track"):
            TimeTrialEnv(track="nonexistent-circuit")
