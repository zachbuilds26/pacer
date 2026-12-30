import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sendWelcomeAnimation,
  shouldSendWelcomeAnimation,
  welcomeAnimationGif,
} from "../src/welcomeAnimation.js";

test("welcome animation: new users only, returning users skip it", async () => {
  assert.equal(shouldSendWelcomeAnimation(true), true);
  assert.equal(shouldSendWelcomeAnimation(false), false);
  let sends = 0;
  const send = async () => {
    sends += 1;
  };
  assert.equal(await sendWelcomeAnimation(false, send), false);
  assert.equal(sends, 0); // returning user: straight to welcome
  assert.equal(await sendWelcomeAnimation(true, send), true);
  assert.equal(sends, 1);
});

test("welcome animation: send failure never blocks the welcome", async () => {
  const sent = await sendWelcomeAnimation(true, async () => {
    throw new Error("telegram down");
  });
  assert.equal(sent, false); // swallowed; caller still sends welcome
});

test("welcome animation asset: real GIF, small, cached", () => {
  const gif = welcomeAnimationGif();
  assert.equal(gif.subarray(0, 6).toString("ascii"), "GIF89a");
  assert.ok(gif.length > 10_000 && gif.length < 5_000_000, `${gif.length} bytes`);
  assert.equal(welcomeAnimationGif(), gif); // same cached buffer
});
