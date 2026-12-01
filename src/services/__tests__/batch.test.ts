import { describe, expect, it } from 'vitest';
import { makeBatches } from '../fulltext';
import { buildBatchUserMessage, parseBatchReply, parseBatchReplyPartial, segmentStream } from '../translate';

describe('batch <seg> protocol', () => {
  it('builds numbered segments', () => {
    expect(buildBatchUserMessage(['a', 'b'])).toContain('<seg id="1">a</seg>\n<seg id="2">b</seg>');
  });
  it('parses replies in any order and with surrounding chatter', () => {
    expect(parseBatchReply('Sure!\n<seg id="2">乙</seg>\n<seg id=1> 甲 </seg>', 2)).toEqual(['甲', '乙']);
  });
  it('rejects missing, duplicate, empty or out-of-range ids', () => {
    expect(parseBatchReply('<seg id="1">甲</seg>', 2)).toBeNull();
    expect(parseBatchReply('<seg id="1"></seg><seg id="1">甲</seg>', 2)).toBeNull();
    expect(parseBatchReply('<seg id="1">甲</seg><seg id="1">乙</seg>', 2)).toBeNull();
    expect(parseBatchReply('<seg id="1">甲</seg><seg id="3">乙</seg>', 2)).toBeNull();
  });
  it('recovers valid segments partially when 1-2 tags break', () => {
    const reply = '<seg id="1">一</seg>\n<seg id="2">二</seg>\n<seg id="3">三 未闭合\n<seg id="4">四</seg>';
    expect(parseBatchReply(reply, 4)).toBeNull();
    expect(parseBatchReplyPartial(reply, 4)).toEqual(['一', '二', null, '四']);
    // Duplicate ids are invalidated individually without discarding other valid ids
    expect(parseBatchReplyPartial('<seg id="1">甲</seg><seg id="2">乙</seg><seg id="2">丙</seg>', 2)).toEqual(['甲', null]);
  });
});

describe('adaptive short-segment batching', () => {
  it('packs 73 short nomenclature items into 4-5 batches instead of 13 when batchSize=6', () => {
    const entries = Array.from({ length: 73 }, (_, i) => ({
      item: { text: `upper bound of property {v0} in tank ${i + 1}` },
    }));
    const batches = makeBatches(entries, 6);
    expect(batches.length).toBeLessThanOrEqual(5);
    expect(batches.flat().length).toBe(73);
  });
  it('respects batchSize=1 strictly even for short entries', () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({ item: { text: `item ${i}` } }));
    expect(makeBatches(entries, 1).length).toBe(5);
  });
  it('keeps normal long prose paragraphs capped at batchSize', () => {
    const entries = Array.from({ length: 12 }, () => ({ item: { text: 'a'.repeat(400) } }));
    const batches = makeBatches(entries, 6);
    expect(batches.map((b) => b.length)).toEqual([6, 6]);
  });
});

describe('streaming <seg> replies', () => {
  it('emits each segment once, as soon as it is closed', () => {
    const got: [number, string][] = [];
    const feed = segmentStream(3, (i, t) => got.push([i, t]));
    const reply = '<seg id="1">甲</seg>\n<seg id="2">乙乙</seg>\n<seg id="3">丙</seg>';
    for (let n = 1; n <= reply.length; n++) feed(reply.slice(0, n));
    expect(got).toEqual([[0, '甲'], [1, '乙乙'], [2, '丙']]);
  });
  it('waits for the closing tag and skips junk ids or empty segments', () => {
    const got: [number, string][] = [];
    const feed = segmentStream(2, (i, t) => got.push([i, t]));
    feed('<seg id="1">半句');
    expect(got).toEqual([]);
    feed('<seg id="1">半句</seg><seg id="5">x</seg><seg id="2"> </seg>');
    expect(got).toEqual([[0, '半句']]);
  });
});
