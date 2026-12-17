// Story calendars only. Never infer a date from the device clock or the number
// of messages. Periods are windows, so "明晚" does not turn into an exact hour.
const periods = [
    [/凌晨/, 0, 6], [/清晨|晨间|拂晓|明晨|今晨|早/, 5, 9],
    [/上午/, 6, 12], [/中午|正午/, 11, 14], [/午后|下午/, 12, 18],
    [/傍晚|黄昏/, 17, 20], [/深夜/, 22, 24], [/晚|夜里|夜间|入夜|明夜|今夜/, 18, 24],
    [/午夜/, 0, 1]
];
const relativeDays = [
    [/大后天|大后日/, 3], [/后天|后日/, 2],
    [/明天|明日|明晚|明早|明晨|明夜|次日|翌日/, 1],
    [/今天|今日|今早|今晨|今晚|今夜|当日|当晚|当天/, 0]
];

function numeral(raw) {
    const n = raw.replace(/两/g, '二').replace(/零/g, '〇')
        .replace(/[〇一二三四五六七八九]/g, c => '〇一二三四五六七八九'.indexOf(c));
    const parts = /^(?:(\d)百)?(?:(\d?)十)?(\d*)$/.exec(n);
    return parts ? String(100 * Number(parts[1] || 0) +
        10 * (parts[2] === '' ? 1 : Number(parts[2] || 0)) + Number(parts[3])) : raw;
}

function clean(s) {
    return typeof s === 'string' ? s.slice(0, 120).normalize('NFKC')
        .replace(/[零〇一二两三四五六七八九十百]+(?=年|月|日|号|天|点|时|分)/g, numeral)
        .replace(/(\d)\s*([年月日号天])/g, '$1$2').replace(/([年月第])\s+(?=\d)/g, '$1') : '';
}

function dateParts(s) {
    const ordinal = /第\s*(\d+)\s*[天日]|\bDay\s*(\d+)\b/i.exec(s);
    if (ordinal) return { day: Number(ordinal[1] || ordinal[2]) };
    // Never interpret a fictional era as a Gregorian date.
    if (/农历|阴历|闰月|初[一二三四五六七八九十]|(?:^|\D)\d{1,3}年/.test(s)) return null;
    const ymd = /(?:^|[^\d年:])(?:(\d{4})(?:年|[-/.]))?(\d{1,2})(?:月|[-/.])(\d{1,2})(?:日|号|(?![\d:]))/.exec(s);
    return ymd && { year: Number(ymd[1]) || 0, month: Number(ymd[2]), date: Number(ymd[3]) };
}

function dateDelta(from, to) {
    if (!from || !to) return null;
    if (from.day != null || to.day != null) {
        return from.day != null && to.day != null ? to.day - from.day : null;
    }
    // Yearless month/day stamps share a reference year. Allow December → January.
    const rollover = from.month === 12 && to.month === 1 ? 1 : 0;
    const y1 = from.year || (to.year ? to.year - rollover : 2001);
    const y2 = to.year || y1 + rollover;
    const days = (d, y) => {
        const t = new Date(Date.UTC(y, d.month - 1, d.date));
        return t.getUTCFullYear() === y && t.getUTCMonth() === d.month - 1 && t.getUTCDate() === d.date
            ? t.getTime() / 86400000 : NaN;
    };
    const diff = days(to, y2) - days(from, y1);
    return Number.isFinite(diff) ? diff : null;
}

function clock(s) {
    const part = periods.find(([re]) => re.test(s));
    const hm = /(?:^|\D)(\d{1,2})(?::(\d{2})(?!\d)|[点时](半|一刻|三刻|\d{1,2})?)/.exec(s);
    if (hm) {
        let hour = Number(hm[1]);
        const mm = hm[2] || hm[3] || '0';
        const minute = ({半:30, 一刻:15, 三刻:45})[mm] ?? Number(mm);
        if (hour > 23 || minute > 59) return null;
        if (part && part[1] >= 11 && hour >= 1 && hour < 12 && !(part[1] === 11 && hour === 11)) hour += 12;
        if (part && part[1] === 0 && hour === 12) hour = 0;
        const time = hour * 60 + minute;
        return { start: time, end: time, exact: true };
    }
    if (part) return { start: part[1] * 60, end: part[2] * 60 - 1 };
    return null;
}

// Returns a cue for writing, never a decision that a promise has been broken.
export function commitmentTimeStage(triggerTime, createdStoryTime, currentStoryTime) {
    const when = clean(triggerTime);
    const now = clean(currentStoryTime);
    if (!when || !now || /(?:不明|未知|未定|不详|待定|下次|每[天周月日]|如果|假如|可能)/.test(when)) return '';
    const targetDay = dateParts(when), today = dateParts(now);
    const offset = /(\d+)[天日](?:以|之)?后/.exec(when);
    const relative = offset ? Number(offset[1]) : relativeDays.find(([re]) => re.test(when))?.[1];
    let days = 0;
    if (targetDay || relative != null) {
        const origin = dateParts(clean(createdStoryTime));
        const elapsed = dateDelta(origin, today);
        if (elapsed < 0) return '';
        if (targetDay) {
            // A yearless January appointment made in December is still ahead.
            const scheduled = dateDelta(origin, targetDay);
            days = scheduled != null && elapsed != null ? elapsed - scheduled : dateDelta(targetDay, today);
        } else {
            days = elapsed == null ? null : elapsed - relative;
        }
        if (days == null) return '';
    } else if (!/^(?:(?:清晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里|凌晨|深夜|午夜)\s*)?(?:\d{1,2}(?::\d{2}|[点时](?:半|[一三]刻|\d{1,2}分?)?))?$/.test(when)) {
        // An unsupported calendar (or a named hour such as 子时) is comparable
        // only if the actual scene label itself is the exact agreed time.
        return when === now && /[年月日时天]/.test(when) ? 'due' : '';
    }
    const target = clock(when);
    if (!target) {
        if (/[:点时]|\d+分/.test(when)) return when === now && /[子丑寅卯辰巳午未申酉戌亥]时/.test(when) ? 'due' : '';
        return days === 0 ? 'due' : days > 0 ? 'late' : '';
    }
    // A precise 23:45 appointment is still due at 00:14 the next day.
    // Keep day-only behaviour when the entire grace window is on one date.
    const deadline = target.end + (target.exact ? 29 : 0);
    if (days * 1440 > deadline) return 'late';
    if (days < -1) return '';
    const current = clock(now);
    if (!current) return '';
    const start = current.start + days * 1440;
    const end = current.end + days * 1440;
    // Clock appointments get a half-hour window. A period label only counts
    // if its whole range fits, e.g. "晚上" cannot establish that 20:00 has passed.
    if (start > deadline) return 'late';
    if (start >= target.start && end <= deadline) return 'due';
    if (start >= target.start - 60 && end < target.start) return 'near';
    return '';
}
