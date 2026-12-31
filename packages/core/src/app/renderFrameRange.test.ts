import {describe, expect, test} from 'vitest';
import {getRenderFrameRange} from './renderFrameRange';

const secondsToFramesAt30 = (seconds: number) => Math.ceil(seconds * 30);

describe('getRenderFrameRange', () => {
  test('keeps explicit frames whose time does not convert back exactly', () => {
    // A render worker given frames 249-496 as seconds used to render 250-497.
    expect(secondsToFramesAt30(496 / 30)).toBe(497);
    expect(
      getRenderFrameRange(
        {range: [249 / 30, 496 / 30], frameRange: [249, 496]},
        secondsToFramesAt30,
      ),
    ).toEqual([249, 496]);
  });

  test('converts seconds when no frame range is given', () => {
    expect(getRenderFrameRange({range: [1, 30]}, secondsToFramesAt30)).toEqual([
      30, 900,
    ]);
  });
});
