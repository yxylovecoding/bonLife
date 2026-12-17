// Calendar facts are owned by bonCal; payroll templates remain in BonBills.
export * from '../boncal/daily.js';
import { DEFAULT_INTERNSHIP_RULES } from '../boncal/daily.js';
import type { AppConfig, InternshipProfile, InternshipRules } from '../models/types.js';

export function hasLegacyDailyHousing(rules: InternshipRules) {
  return rules.housingKind === 'residence' || rules.housingKind === 'attendance';
}

export function monthlyHousingProration(rules: InternshipRules) {
  if (rules.housingProration) return rules.housingProration;
  if (rules.housingKind !== 'monthly') return 'attendance';
  return rules.housingProrated ? 'calendar' : 'fixed';
}

export function migratedProfiles(config: Partial<AppConfig>): InternshipProfile[] {
  if (config.internshipProfiles) return config.internshipProfiles.map(profile => {
    const legacy = (config.incomeItems ?? []).find(item => item.id === profile.legacyIncomeId);
    return profile.legacyIncomeId && (profile.name === '当前公司' || profile.name === legacy?.name)
      ? { ...profile, name: '字节模式' } : profile;
  });
  return (config.incomeItems ?? []).filter(i => i.dailyRate !== undefined && i.tagKind === 'intern').map(i => ({
    id: `company_${i.id}`, name: '字节模式', revision: 1, legacyIncomeId: i.id,
    rules: { ...DEFAULT_INTERNSHIP_RULES, salary: i.dailyRate!, taxRuleText: i.taxRuleText,
      cycle: 'beforePay', payMonthOffset: 0, payKind: 'lastWorkingDay' },
  }));
}
export function showsCompanyPayrollCutoff(profile: InternshipProfile | undefined, legacyPreference = true): boolean {
  return profile?.showPayrollCutoffMarkers ?? (profile?.legacyIncomeId ? legacyPreference : true);
}

const INTERNSHIP_DISPLAY_NAMES: Record<string, string> = {
  实习: '字节实习',
  字节: '字节实习',
  字节模式: '字节实习',
  字节跳动: '字节实习',
  当前公司: '字节实习',
  bytedance: '字节实习',
  腾讯: '腾讯实习',
  tencent: '腾讯实习',
};

/** Read-only label. Stored company names and payroll amounts stay unchanged. */
export function internshipDisplayName(name: string | undefined | null): string {
  const trimmed = (name ?? '').trim();
  return INTERNSHIP_DISPLAY_NAMES[trimmed.toLowerCase().replace(/\s+/g, '')] ?? trimmed;
}
