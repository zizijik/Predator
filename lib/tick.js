// 예약 확인: 설정한 일정이 지났고 아직 처리하지 않았다면 탐색 실행 (누락분 포함)
import { readState, updateState } from './store.js';
import { dueCheck } from './schedule.js';
import { runScan } from './scan.js';

export async function tick(source = 'scheduler') {
  updateState(s => { s.scan.firstSeenAt ||= new Date().toISOString(); s.scan.lastTickAt = new Date().toISOString(); s.scan.lastTickSource = source; });
  const s = readState();
  const d = dueCheck(s.settings, s.scan);
  if (!d.due) return { ran: false, ...d };
  const slot = d.slot.toISOString();
  if (d.missed) updateState(st => { st.scan.missedNotice = { slot, detectedAt: new Date().toISOString(), lateMin: d.lateMin }; });
  const r = await runScan({ trigger: d.missed ? 'missed' : 'scheduled', slot });
  return { ran: true, missed: d.missed, slot, result: r };
}
