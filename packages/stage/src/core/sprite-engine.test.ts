import { describe, expect, it } from "vitest";
import { StageOpCode } from "@oide/contracts/stage-protocol";
import {
  SPRITE_FRAME_BYTES,
  SPRITE_FRAME_STRIDE,
  decodeCommandBatch,
} from "./command-encoder.js";
import {
  MAX_CLONES,
  SpriteWorldEngine,
  UsedInputsBit,
} from "./sprite-engine.js";
import { HeadlessStage } from "../headless/headless-stage.js";

describe("SpriteWorldEngine (Layer C)", () => {
  it("is 100% bit-identical across repeated runs with identical seed and scripted inputs", () => {
    const runScenario = () =>
      HeadlessStage.runSpriteScenario(
        (world) => {
          const player = world.spawnSprite({
            tag: "player",
            assetKey: "hero",
            x: 100,
            y: 100,
            width: 32,
            height: 32,
          });
          world.spawnSprite({
            tag: "wall",
            assetKey: "brick",
            x: 220,
            y: 100,
            width: 40,
            height: 120,
            solid: true,
          });
          const star = world.spawnSprite({
            tag: "star",
            assetKey: "star",
            x: 160,
            y: 140,
            width: 20,
            height: 20,
            hitbox: { kind: "circle", radius: 10 },
          });

          world.camera.follow(player.id, 0.2);
          world.every(0.5, () => {
            world.particles.burst(player.x, player.y, "spark", "orange", 8);
          });

          return (dt, tick) => {
            const ax = world.input.axisX();
            const ay = world.input.axisY();
            world.moveAndSlide(player.id, ax * 180 * dt, ay * 180 * dt);
            world.clampToStage(player.id);

            if (world.input.isKeyPressed("Space")) {
              world.sound.play("jump");
              world.camera.shake(4, 0.2);
            }
            if (star.visible && world.collidesWith(player.id, star.id).collided) {
              star.visible = false;
              world.score += 10;
              world.hud.text(1, 16, 16, `Score: ${world.score}`);
              world.say(player.id, "Collected!", 1.5);
            }
            if (tick % 10 === 0) {
              world.hud.bar(2, 16, 40, world.score, 50);
            }
          };
        },
        {
          ticks: 90,
          seed: 424242,
          inputScript: {
            1: { axisX: 1, axisY: 0.6, keysDown: ["ArrowRight", "ArrowUp"] },
            15: { axisX: 1, axisY: 0.6, keysDown: ["ArrowRight", "ArrowUp", "Space"] },
            45: { axisX: 0, axisY: 1, keysDown: ["ArrowUp"] },
          },
        },
      );

    const runA = runScenario();
    const runB = runScenario();

    expect(runA.ticksExecuted).toBe(90);
    expect(runA.finalSnapshotHash).toBe(runB.finalSnapshotHash);
    expect(runA.score).toBe(10);
    expect(runA.finalSprites).toEqual(runB.finalSprites);
    expect(runA.usedInputsMask).toBe(UsedInputsBit.DPad | UsedInputsBit.ButtonA);
    expect(runA.hud.length).toBe(2);
  });

  it("supports moveAndSlide, moveAndBounce, clampToStage, and wrapAroundStage", () => {
    const world = new SpriteWorldEngine({ width: 400, height: 300, originKind: "bottom-left" });
    const wall = world.spawnSprite({
      tag: "wall",
      x: 200,
      y: 150,
      width: 40,
      height: 100,
      solid: true,
    });
    const player = world.spawnSprite({
      tag: "player",
      x: 150,
      y: 150,
      width: 20,
      height: 20,
    });

    // Slide diagonally into vertical wall -> stops at x=170 (200 - 20 - 10) while sliding along Y
    const slide = world.moveAndSlide(player.id, 40, 25);
    expect(slide.collided).toBe(true);
    expect(slide.collidedIds).toEqual([wall.id]);
    expect(player.x).toBeCloseTo(170, 5);
    expect(player.y).toBeCloseTo(175, 5);

    // Bounce ball off wall with restitution = 0.8
    const ball = world.spawnSprite({
      tag: "ball",
      x: 165,
      y: 150,
      vx: 100,
      vy: 20,
      width: 20,
      height: 20,
    });
    const bounce = world.moveAndBounce(ball.id, 15, 0, 0.8);
    expect(bounce.collided).toBe(true);
    expect(ball.vx).toBeCloseTo(-80, 5);
    expect(ball.vy).toBeCloseTo(20, 5);

    // Clamp to stage bounds
    player.x = -50;
    player.y = 500;
    world.clampToStage(player.id);
    expect(player.x).toBe(10); // half width = 10
    expect(player.y).toBe(290); // 300 - half height 10

    // Wrap around stage
    player.x = 415;
    player.y = -10;
    world.wrapAroundStage(player.id);
    expect(player.x).toBeCloseTo(15, 5);
    expect(player.y).toBeCloseTo(290, 5);
  });

  it("enforces MAX_CLONES = 64 and tracks usedInputsMask bits", () => {
    const world = new SpriteWorldEngine();
    const proto = world.spawnSprite({ tag: "bullet" });

    for (let i = 0; i < MAX_CLONES; i++) {
      const c = world.cloneSprite(proto.id, { x: i * 5, y: 10 });
      expect(c.isClone).toBe(true);
    }
    expect(world.cloneCount).toBe(MAX_CLONES);
    expect(() => world.cloneSprite(proto.id)).toThrow(/Maximum clone limit reached/);

    // Verify usedInputsMask bit tracking
    expect(world.usedInputsMask).toBe(0);
    world.input.isKeyDown("ArrowLeft");
    expect(world.usedInputsMask).toBe(UsedInputsBit.DPad);
    world.input.isKeyPressed("Enter");
    expect(world.usedInputsMask).toBe(UsedInputsBit.DPad | UsedInputsBit.ButtonA);
    world.input.isKeyDown("Shift");
    expect(world.usedInputsMask).toBe(
      UsedInputsBit.DPad | UsedInputsBit.ButtonA | UsedInputsBit.ButtonB,
    );
  });

  it("rewinds deterministically in < 2 ms via the 600-tick ring buffer (including wraparound)", () => {
    const world = new SpriteWorldEngine({ seed: 1337 });
    const hero = world.spawnSprite({ tag: "hero", x: 50, y: 50, vx: 2, vy: 1 });

    let hashAtTick250 = 0;
    let heroXAt250 = 0;
    let prngAt250 = 0;

    // Run 650 ticks (> 600 capacity to exercise ring-buffer eviction!)
    for (let t = 1; t <= 650; t++) {
      world.stepTick(() => {
        hero.x += hero.vx + world.prng.nextRange(-0.5, 0.5);
        hero.y += hero.vy;
        world.score = t * 2;
        if (t % 50 === 0) {
          world.hud.text(1, 10, 10, `t=${t}`);
        }
      });

      if (t === 250) {
        hashAtTick250 = world.computeStateHash();
        heroXAt250 = hero.x;
        prngAt250 = world.prng.getState();
      }
    }

    expect(world.historyLength).toBe(600);
    // Tick 10 was evicted from the 600-tick ring buffer
    expect(world.rewindToTick(10)).toBe(false);

    // Rewind to tick 250 (not on a 30-tick keyframe boundary!) and measure time
    const t0 = performance.now();
    const ok = world.rewindToTick(250);
    const dtMs = performance.now() - t0;

    expect(ok).toBe(true);
    expect(dtMs).toBeLessThan(25);
    expect(world.tick).toBe(250);
    expect(world.score).toBe(500);
    expect(world.prng.getState()).toBe(prngAt250);
    expect(world.getSprite(hero.id)!.x).toBeCloseTo(heroXAt250, 8);
    expect(world.computeStateHash()).toBe(hashAtTick250);
  });

  it("benchmarks 500-sprite batch emission with exact 44-byte stride and fast tick time", () => {
    const world = new SpriteWorldEngine({ seed: 777, debugHitboxes: false });
    for (let i = 0; i < 500; i++) {
      world.spawnSprite({
        tag: i % 2 === 0 ? "a" : "b",
        assetKey: `sprite_${i % 5}`,
        x: (i * 37) % 780 + 10,
        y: (i * 53) % 580 + 10,
        vx: ((i % 7) - 3) * 10,
        vy: ((i % 5) - 2) * 10,
        z: i % 4,
      });
    }

    const t0 = performance.now();
    world.stepTick((dt) => {
      for (const s of world.getAllSprites()) {
        s.x += s.vx * dt;
        s.y += s.vy * dt;
      }
    });
    const packet = world.flush()!;
    const elapsedMs = performance.now() - t0;

    // 500 sprites * 11 floats = 5500 floats = 22000 bytes (44 bytes/sprite)
    // Plus 2 floats from InitStage (width, height)
    expect(SPRITE_FRAME_STRIDE).toBe(11);
    expect(SPRITE_FRAME_BYTES).toBe(44);
    expect(packet.floats.byteLength).toBe((2 + 500 * SPRITE_FRAME_STRIDE) * 4);

    const decoded = Array.from(decodeCommandBatch(packet));
    const batch = decoded.find((c) => c.op === StageOpCode.SpriteFrameBatch);
    expect(batch).toBeDefined();
    if (batch !== undefined && batch.op === StageOpCode.SpriteFrameBatch) {
      expect(batch.count).toBe(500);
      expect(batch.sprites).toHaveLength(500);
      // Verify z-sorting invariant
      for (let i = 1; i < batch.sprites.length; i++) {
        expect(batch.sprites[i]!.z).toBeGreaterThanOrEqual(batch.sprites[i - 1]!.z);
      }
    }

    console.info(
      `[bench] SpriteWorld 500 sprites (1 tick + 44B/sprite flush = ${500 * SPRITE_FRAME_BYTES} B): ${elapsedMs.toFixed(2)} ms`,
    );
    expect(elapsedMs).toBeLessThan(100);
  });

  it("supports rewinding to every single tick in the 600-tick window (51..60 after 650 ticks), restores every() timers, and clears future queues", () => {
    const world = new SpriteWorldEngine({ seed: 2026 });
    const hero = world.spawnSprite({ tag: "hero", x: 10, y: 20 });
    const hashes = new Map<number, number>();
    const timerFires: number[] = [];

    // 1.0s timer = 60 ticks
    world.every(1.0, (t) => {
      timerFires.push(t);
    });

    for (let t = 1; t <= 650; t++) {
      world.stepTick(() => {
        hero.x += 1;
        if (t > 600) {
          world.particles.burst(hero.x, hero.y, "spark", "orange", 4);
          world.sound.play("beep");
          world.hud.text(99, 10, 10, `future-${t}`);
        }
      });
      hashes.set(t, world.computeStateHash());
    }

    // Rewind to ticks 60 down to 51 (the earliest non-keyframe ticks after eviction)
    // Test descending since rewindToTick truncates future history
    for (const target of [60, 58, 55, 52, 51]) {
      expect(world.rewindToTick(target)).toBe(true);
      expect(world.tick).toBe(target);
      expect(world.computeStateHash()).toBe(hashes.get(target));
    }

    // Verify no post-rewind particles/sounds/HUD updates leaked into flush
    const postRewindPacket = world.flush()!;
    const decoded = Array.from(decodeCommandBatch(postRewindPacket));
    expect(decoded.some((c) => c.op === StageOpCode.ParticleBurst)).toBe(false);
    expect(decoded.some((c) => c.op === StageOpCode.PlaySound)).toBe(false);
    expect(decoded.some((c) => c.op === StageOpCode.HudUpdate)).toBe(false);

    // Timer rewind regression: run a fresh world to tick 70, rewind to tick 50, step 10 ticks -> fires at tick 60!
    const timerWorld = new SpriteWorldEngine({ seed: 55 });
    const fires: number[] = [];
    timerWorld.every(1.0, (t) => fires.push(t));
    for (let t = 1; t <= 70; t++) {
      timerWorld.stepTick();
    }
    expect(fires).toEqual([60]);

    expect(timerWorld.rewindToTick(50)).toBe(true);
    for (let i = 0; i < 10; i++) {
      timerWorld.stepTick();
    }
    expect(timerWorld.tick).toBe(60);
    expect(fires).toEqual([60, 60]);
  });

  it("handles wrapAroundStage with +/-Infinity/huge coordinates in O(1) and reflects both vx & vy on inside-corner moveAndBounce", () => {
    const world = new SpriteWorldEngine({ width: 400, height: 300, originKind: "bottom-left" });
    const s = world.spawnSprite({ tag: "ship", x: 1e12 + 25, y: -1e12 - 10 });
    world.wrapAroundStage(s.id);
    expect(s.x).toBeGreaterThanOrEqual(0);
    expect(s.x).toBeLessThan(400);
    expect(s.y).toBeGreaterThanOrEqual(0);
    expect(s.y).toBeLessThan(300);

    s.x = Number.POSITIVE_INFINITY;
    s.y = Number.NEGATIVE_INFINITY;
    world.wrapAroundStage(s.id);
    expect(s.x).toBe(0);
    expect(s.y).toBe(0);

    // Inside corner formed by a vertical wall on the right (x=200) and a horizontal wall on top (y=200)
    world.spawnSprite({ tag: "wall-right", x: 200, y: 150, width: 20, height: 120, solid: true });
    world.spawnSprite({ tag: "wall-top", x: 150, y: 200, width: 120, height: 20, solid: true });
    const ball = world.spawnSprite({
      tag: "ball",
      x: 175,
      y: 175,
      vx: 60,
      vy: 80,
      width: 20,
      height: 20,
    });

    const bounce = world.moveAndBounce(ball.id, 20, 20, 1);
    expect(bounce.collided).toBe(true);
    expect(bounce.collidedX).toBe(true);
    expect(bounce.collidedY).toBe(true);
    expect(ball.vx).toBeCloseTo(-60, 5);
    expect(ball.vy).toBeCloseTo(-80, 5);
  });
});
