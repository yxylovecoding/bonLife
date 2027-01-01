import { describe,it,expect } from 'vitest';
import { isStaleLegacyMonthlyUpload, mergeMonthlySync } from './monthlySyncMerge';
const before = { records: [{ yearMonth:'2026-12', investmentInheritanceRevision:1, investTotal:39064.08, accumulatedProfit:1525.14, investPositionItems:{ gold:[{id:'g',shares:10}] }, income:100 }, { yearMonth:'2027-01', investmentInheritanceRevision:1, investTotal:31903.75, accumulatedProfit:1169.77 }] };
const closed = { records: [{ ...before.records[0], investmentInheritanceRevision:2, investTotal:31903.75, accumulatedProfit:1169.77, investPositionItems:{ gold:[{id:'g',shares:12}] } }, { ...before.records[1], investmentInheritanceRevision:2, investmentRolledOverFrom:'2026-12' }] };
describe('month close cloud concurrency',()=>{
  it('saves both corrected months when stale device is still open',()=>{
    expect(mergeMonthlySync(before,closed,before)).toEqual(closed);
    expect(isStaleLegacyMonthlyUpload(before,closed)).toBe(true);
  });
  it('keeps newer investment snapshots and unrelated edits from another device',()=>{
    const oldDevice = { records:[{...before.records[0],income:500,investTotal:39100},before.records[1]] };
    expect(mergeMonthlySync(before,oldDevice,closed)).toEqual({records:[{...closed.records[0],income:500},closed.records[1]]});
  });
  it('does not silently discard an unsaved manual investment edit',()=>{
    const pending = {records:[{...before.records[0],investmentEditedAt:'2027-01-02T01:00:00Z'},before.records[1]]};
    expect(()=>mergeMonthlySync(before,pending,closed)).toThrow('本机编辑已保留');
  });
  it('allows later legitimate updates based on the latest cloud generation',()=>{
    const later = { records:[closed.records[0],{...closed.records[1],accumulatedProfit:1200}] };
    expect(mergeMonthlySync(closed,later,closed)).toEqual(later);
  });
});
