const { query, getPoolStatus } = require('../config/database');
const cacheService = require('../services/cacheService');
const analyticsCacheService = require('../services/analyticsCacheService');
const analyticsAggService = require('../services/analyticsAggService');
const logger = require('../utils/logger');

const AGG_COVERAGE_CACHE = new Map();
const ANALYTICS_CACHE_VERSION = 'full-history-v3';

function alignTimeToSlotText(value, granularity) {
  if (!value) {
    return '';
  }
  const normalized = String(value).trim().replace('T', ' ');
  const datePart = normalized.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    return '';
  }
  if (granularity === 'month') {
    return `${datePart.slice(0, 7)}-01 00:00:00`;
  }
  if (granularity === 'day') {
    return `${datePart} 00:00:00`;
  }
  const hourPart = normalized.length >= 13 ? normalized.slice(11, 13) : '00';
  if (!/^\d{2}$/.test(hourPart)) {
    return '';
  }
  return `${datePart} ${hourPart}:00:00`;
}

function getExpectedSlotCount(alignedStart, alignedEnd, granularity) {
  const startDate = parseDateTimeInput(alignedStart);
  const endDate = parseDateTimeInput(alignedEnd);
  if (!startDate || !endDate || endDate < startDate) {
    return 0;
  }

  if (granularity === 'month') {
    return (
      (endDate.getFullYear() - startDate.getFullYear()) * 12 +
      (endDate.getMonth() - startDate.getMonth()) +
      1
    );
  }

  const stepMs = granularity === 'day' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  return Math.floor((endDate.getTime() - startDate.getTime()) / stepMs) + 1;
}

function getRawSlotColumnForGranularity(granularity) {
  if (granularity === 'month') {
    return 'month_ts';
  }
  if (granularity === 'day') {
    return 'day_ts';
  }
  return 'hour_ts';
}

function buildSlotTexts(alignedStart, alignedEnd, granularity) {
  const endDate = parseDateTimeInput(alignedEnd);
  let cursor = parseDateTimeInput(alignedStart);
  const slots = [];

  while (cursor && endDate && cursor <= endDate) {
    slots.push(formatDateToSqlText(cursor));
    cursor = addGranularity(cursor, granularity, 1);
  }

  return slots;
}

function formatDateToSqlText(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function clampValue(value, min, max) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(Math.max(value, min), max);
}

function parseDateTimeInput(value) {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const normalized = String(value).trim().replace('T', ' ');
  if (!normalized) {
    return null;
  }
  const match = normalized.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (match) {
    const [, year, month, day, hour = '00', minute = '00', second = '00'] =
      match;
    const parsed = new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      0,
    );
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isFullDayAlignedRange(startTime = '', endTime = '') {
  const startDate = parseDateTimeInput(startTime);
  const endDate = parseDateTimeInput(endTime);
  if (!startDate || !endDate || endDate < startDate) {
    return false;
  }

  const startAligned =
    startDate.getHours() === 0 &&
    startDate.getMinutes() === 0 &&
    startDate.getSeconds() === 0;
  const endAligned =
    endDate.getHours() === 23 &&
    endDate.getMinutes() === 59 &&
    endDate.getSeconds() >= 0;

  return startAligned && endAligned;
}

function buildAnalyticsMeta({
  source = 'raw',
  cacheHit = false,
  generatedAt = '',
  lastUpdatedAt = '',
  busyFallback = false,
  busyReason = '',
} = {}) {
  const normalizedSource = String(source || 'raw').trim() || 'raw';
  const effectiveSource =
    cacheHit && !normalizedSource.startsWith('cache')
      ? `cache+${normalizedSource}`
      : normalizedSource;
  const normalizedUpdatedAt = lastUpdatedAt || generatedAt || null;

  return {
    source: effectiveSource,
    cacheHit: Boolean(cacheHit),
    cacheTime: cacheHit ? normalizedUpdatedAt : null,
    dataFreshness: cacheHit ? 'cached' : 'fresh',
    lastUpdatedAt: normalizedUpdatedAt,
    busyFallback: Boolean(busyFallback),
    busyReason: busyFallback ? busyReason || null : null,
  };
}

function buildAnalyticsEnvelope(
  data,
  { source = 'raw', generatedAt = '' } = {},
) {
  return {
    __analyticsEnvelope: true,
    data,
    meta: {
      source,
      generatedAt: generatedAt || formatDateToSqlText(new Date()),
    },
  };
}

function unpackAnalyticsEnvelope(payload) {
  if (
    payload &&
    typeof payload === 'object' &&
    payload.__analyticsEnvelope === true &&
    'data' in payload
  ) {
    return payload;
  }
  return null;
}

function resolveCachedAnalyticsResult(
  cached,
  includeMeta = false,
  metaPatch = {},
) {
  const envelope = unpackAnalyticsEnvelope(cached);
  if (envelope) {
    const data = envelope.data;
    if (!includeMeta) {
      return data;
    }
    return {
      data,
      meta: buildAnalyticsMeta({
        source: envelope.meta?.source || 'cache',
        cacheHit: true,
        generatedAt: envelope.meta?.generatedAt || '',
        lastUpdatedAt: envelope.meta?.lastUpdatedAt || '',
        busyFallback: metaPatch.busyFallback === true,
        busyReason: metaPatch.busyReason || '',
      }),
    };
  }

  if (!includeMeta) {
    return cached;
  }

  return {
    data: cached,
    meta: buildAnalyticsMeta({
      source: 'cache',
      cacheHit: true,
      busyFallback: metaPatch.busyFallback === true,
      busyReason: metaPatch.busyReason || '',
    }),
  };
}

function finalizeAnalyticsResult(
  data,
  {
    includeMeta = false,
    source = 'raw',
    generatedAt = '',
    busyFallback = false,
    busyReason = '',
  } = {},
) {
  if (!includeMeta) {
    return data;
  }

  return {
    data,
    meta: buildAnalyticsMeta({
      source,
      cacheHit: false,
      generatedAt,
      lastUpdatedAt: generatedAt,
      busyFallback,
      busyReason,
    }),
  };
}

function getAnalyticsBusyContext() {
  const poolStatus = getPoolStatus();
  const aggStatus = analyticsAggService.getAggStatus();
  const connectionLimit = Number(poolStatus?.config?.connectionLimit) || 0;
  const activeConnections = Number(poolStatus?.activeConnections) || 0;
  const queueLength = Number(poolStatus?.queueLength) || 0;
  const activeRatio =
    connectionLimit > 0 ? activeConnections / connectionLimit : 0;
  const queueThreshold =
    Number(process.env.ANALYTICS_BUSY_QUEUE_THRESHOLD) || 10;
  const ratioThreshold =
    Number(process.env.ANALYTICS_BUSY_ACTIVE_CONNECTION_RATIO) || 0.85;

  if (aggStatus?.isRefreshing) {
    return {
      busy: true,
      reason: '聚合刷新进行中，优先返回最近一次缓存结果',
      poolStatus,
      aggStatus,
    };
  }

  if (queueLength >= queueThreshold || activeRatio >= ratioThreshold) {
    return {
      busy: true,
      reason: '数据库连接池繁忙，优先返回最近一次缓存结果',
      poolStatus,
      aggStatus,
    };
  }

  return {
    busy: false,
    reason: '',
    poolStatus,
    aggStatus,
  };
}

async function getBusyFallbackAnalyticsResult(
  latestKey,
  includeMeta = false,
  busyContext = {},
) {
  if (!busyContext?.busy || !latestKey) {
    return null;
  }

  const cached = await analyticsCacheService.getLatest(latestKey);
  if (cached === null) {
    return null;
  }

  return resolveCachedAnalyticsResult(cached, includeMeta, {
    busyFallback: true,
    busyReason: busyContext.reason || '',
  });
}

async function storeAnalyticsResult(cacheKey, latestKey, data, meta, ttlMs) {
  const envelope = buildAnalyticsEnvelope(data, meta);
  await analyticsCacheService.set(cacheKey, envelope, ttlMs);
  if (latestKey) {
    await analyticsCacheService.rememberLatest(latestKey, envelope, ttlMs);
  }
}

function formatDateToDayText(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatDateToMonthText(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

function formatDateToHourText(date) {
  return `${formatDateToSqlText(date).slice(0, 13)}:00:00`;
}

function floorDateToGranularity(date, granularity) {
  const normalized = new Date(date);
  if (Number.isNaN(normalized.getTime())) {
    return null;
  }

  if (granularity === 'month') {
    normalized.setDate(1);
    normalized.setHours(0, 0, 0, 0);
    return normalized;
  }

  if (granularity === 'day') {
    normalized.setHours(0, 0, 0, 0);
    return normalized;
  }

  if (granularity === 'week') {
    const { year, week } = getISOWeekInfo(normalized);
    return getISOWeekStartDate(year, week);
  }

  normalized.setMinutes(0, 0, 0);
  return normalized;
}

function addGranularity(date, granularity, step = 1) {
  const normalized = new Date(date);
  if (Number.isNaN(normalized.getTime())) {
    return null;
  }

  if (granularity === 'month') {
    normalized.setMonth(normalized.getMonth() + step);
    return normalized;
  }

  if (granularity === 'day') {
    normalized.setDate(normalized.getDate() + step);
    return normalized;
  }

  if (granularity === 'week') {
    normalized.setDate(normalized.getDate() + step * 7);
    return normalized;
  }

  normalized.setHours(normalized.getHours() + step);
  return normalized;
}

function formatDateToGranularityText(date, granularity) {
  if (granularity === 'month') {
    return formatDateToMonthText(date);
  }
  if (granularity === 'day') {
    return formatDateToDayText(date);
  }
  if (granularity === 'week') {
    return formatISOWeekTextFromDate(date);
  }
  return formatDateToHourText(date);
}

function getISOWeekInfo(date) {
  const target = new Date(date);
  target.setHours(0, 0, 0, 0);
  const dayNumber = (target.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNumber + 3); // 调整到周四

  const isoYear = target.getFullYear();
  const firstThursday = new Date(isoYear, 0, 4);
  firstThursday.setHours(0, 0, 0, 0);
  const firstDayNumber = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDayNumber + 3);

  const week =
    1 + Math.round((target - firstThursday) / (7 * 24 * 3600 * 1000));
  return { year: isoYear, week };
}

function formatISOWeekTextFromDate(date) {
  const { year, week } = getISOWeekInfo(date);
  return `${year}-${String(week).padStart(2, '0')}`;
}

function getISOWeekStartDate(year, week) {
  const jan4 = new Date(year, 0, 4, 0, 0, 0, 0);
  const jan4Day = jan4.getDay() || 7;
  const week1Monday = new Date(jan4);
  week1Monday.setDate(jan4.getDate() - jan4Day + 1);
  week1Monday.setHours(0, 0, 0, 0);

  const weekStart = new Date(week1Monday);
  weekStart.setDate(week1Monday.getDate() + (week - 1) * 7);
  return weekStart;
}

function getBucketRangeByPeriod(timePeriod, granularity) {
  const period = String(timePeriod || '').trim();
  if (!period) {
    return { bucketStart: null, bucketEnd: null };
  }

  let bucketStart = null;
  let bucketEnd = null;

  if (granularity === 'hour') {
    bucketStart = parseDateTimeInput(period);
    if (bucketStart) {
      bucketEnd = new Date(bucketStart);
      bucketEnd.setHours(bucketEnd.getHours() + 1);
    }
  } else if (granularity === 'month') {
    const match = period.match(/^(\d{4})-(\d{2})$/);
    if (match) {
      bucketStart = parseDateTimeInput(`${match[1]}-${match[2]}-01 00:00:00`);
      if (bucketStart) {
        bucketEnd = new Date(bucketStart);
        bucketEnd.setMonth(bucketEnd.getMonth() + 1);
      }
    }
  } else if (granularity === 'day') {
    bucketStart = parseDateTimeInput(`${period} 00:00:00`);
    if (bucketStart) {
      bucketEnd = new Date(bucketStart);
      bucketEnd.setDate(bucketEnd.getDate() + 1);
    }
  } else if (granularity === 'week') {
    const match = period.match(/^(\d{4})-(\d{2})$/);
    if (match) {
      const year = Number(match[1]);
      const week = Number(match[2]);
      bucketStart = getISOWeekStartDate(year, week);
      bucketEnd = new Date(bucketStart);
      bucketEnd.setDate(bucketEnd.getDate() + 7);
    }
  }

  return { bucketStart, bucketEnd };
}

function calculateOverlapHours(bucketStart, bucketEnd, queryStart, queryEnd) {
  if (!bucketStart || !bucketEnd || !queryStart || !queryEnd) {
    return 0;
  }
  const overlapStart = Math.max(bucketStart.getTime(), queryStart.getTime());
  const overlapEnd = Math.min(bucketEnd.getTime(), queryEnd.getTime());
  if (overlapEnd <= overlapStart) {
    return 0;
  }
  return (overlapEnd - overlapStart) / (1000 * 60 * 60);
}

function buildAbnormalDurationSummary(data, startTime, endTime) {
  const queryTimeRange =
    startTime && endTime ? `${startTime} ~ ${endTime}` : '-';
  const summaryMap = new Map();

  for (const item of data) {
    if (!item?.asin && !item?.asinId) {
      continue;
    }
    const asin = item.asin || `ASIN-${item.asinId}`;
    const country = item.country || '';
    const key = `${item.asinId || asin}-${country}`;

    if (!summaryMap.has(key)) {
      summaryMap.set(key, {
        key,
        asin,
        country,
        queryTimeRange,
        abnormalCount: 0,
        totalAbnormalDuration: 0,
        minAbnormalDuration: Number.POSITIVE_INFINITY,
        maxAbnormalDuration: 0,
        maxAbnormalTime: '-',
      });
    }

    const summary = summaryMap.get(key);
    const brokenCount = Number(item.brokenCount || 0);
    const abnormalDuration = Number(item.abnormalDuration || 0);

    summary.abnormalCount += brokenCount;
    summary.totalAbnormalDuration += abnormalDuration;

    if (brokenCount > 0 && abnormalDuration > 0) {
      const perAbnormalDuration = abnormalDuration / brokenCount;
      summary.minAbnormalDuration = Math.min(
        summary.minAbnormalDuration,
        perAbnormalDuration,
      );
      if (perAbnormalDuration > summary.maxAbnormalDuration) {
        summary.maxAbnormalDuration = perAbnormalDuration;
        summary.maxAbnormalTime = item.timePeriod || '-';
      }
    }
  }

  return Array.from(summaryMap.values())
    .map((item) => {
      const averageAbnormalDuration =
        item.abnormalCount > 0
          ? item.totalAbnormalDuration / item.abnormalCount
          : 0;
      const minAbnormalDuration =
        item.minAbnormalDuration === Number.POSITIVE_INFINITY
          ? 0
          : item.minAbnormalDuration;
      return {
        key: item.key,
        asin: item.asin,
        country: item.country,
        queryTimeRange: item.queryTimeRange,
        abnormalCount: item.abnormalCount,
        averageAbnormalDuration: Number(averageAbnormalDuration.toFixed(2)),
        minAbnormalDuration: Number(minAbnormalDuration.toFixed(2)),
        maxAbnormalDuration: Number(item.maxAbnormalDuration.toFixed(2)),
        maxAbnormalTime: item.maxAbnormalTime,
      };
    })
    .sort((a, b) => {
      if (b.abnormalCount !== a.abnormalCount) {
        return b.abnormalCount - a.abnormalCount;
      }
      return b.maxAbnormalDuration - a.maxAbnormalDuration;
    });
}

function buildTimeSeriesPeriods(queryStartDate, queryEndDate, granularity) {
  if (!queryStartDate || !queryEndDate || queryEndDate < queryStartDate) {
    return [];
  }

  const periods = [];
  let cursor = floorDateToGranularity(queryStartDate, granularity);

  while (cursor && cursor <= queryEndDate) {
    periods.push(formatDateToGranularityText(cursor, granularity));
    cursor = addGranularity(cursor, granularity, 1);
  }

  return periods;
}

function buildAbnormalDurationSummaryFromIntervals(
  intervalRows,
  startTime,
  endTime,
  queryStartDate,
  queryEndDate,
) {
  const queryTimeRange =
    startTime && endTime ? `${startTime} ~ ${endTime}` : '-';
  const summaryMap = new Map();

  intervalRows.forEach((row) => {
    if (Number(row?.is_broken) !== 1) {
      return;
    }

    const intervalStart = parseDateTimeInput(row.interval_start);
    const intervalEnd =
      parseDateTimeInput(row.interval_end) || queryEndDate || new Date();
    if (!intervalStart || !intervalEnd) {
      return;
    }

    const effectiveStart = new Date(
      Math.max(
        intervalStart.getTime(),
        queryStartDate ? queryStartDate.getTime() : intervalStart.getTime(),
      ),
    );
    const effectiveEnd = new Date(
      Math.min(
        intervalEnd.getTime(),
        queryEndDate ? queryEndDate.getTime() : intervalEnd.getTime(),
      ),
    );
    if (effectiveEnd <= effectiveStart) {
      return;
    }

    const asin = row.asin || row.asin_key || `ASIN-${row.asin_id || '-'}`;
    const country = row.country || '';
    const key = `${row.asin_id || asin}-${country}`;
    const durationHours =
      (effectiveEnd.getTime() - effectiveStart.getTime()) / (1000 * 60 * 60);

    if (!summaryMap.has(key)) {
      summaryMap.set(key, {
        key,
        asin,
        country,
        queryTimeRange,
        abnormalCount: 0,
        totalAbnormalDuration: 0,
        minAbnormalDuration: Number.POSITIVE_INFINITY,
        maxAbnormalDuration: 0,
        maxAbnormalTime: '-',
      });
    }

    const summary = summaryMap.get(key);
    summary.abnormalCount += 1;
    summary.totalAbnormalDuration += durationHours;
    summary.minAbnormalDuration = Math.min(
      summary.minAbnormalDuration,
      durationHours,
    );
    if (durationHours > summary.maxAbnormalDuration) {
      summary.maxAbnormalDuration = durationHours;
      summary.maxAbnormalTime = formatDateToSqlText(effectiveStart);
    }
  });

  return Array.from(summaryMap.values())
    .map((item) => ({
      key: item.key,
      asin: item.asin,
      country: item.country,
      queryTimeRange: item.queryTimeRange,
      abnormalCount: item.abnormalCount,
      averageAbnormalDuration: Number(
        (item.abnormalCount > 0
          ? item.totalAbnormalDuration / item.abnormalCount
          : 0
        ).toFixed(2),
      ),
      minAbnormalDuration: Number(
        (item.minAbnormalDuration === Number.POSITIVE_INFINITY
          ? 0
          : item.minAbnormalDuration
        ).toFixed(2),
      ),
      maxAbnormalDuration: Number(item.maxAbnormalDuration.toFixed(2)),
      maxAbnormalTime: item.maxAbnormalTime,
    }))
    .sort((a, b) => {
      if (b.abnormalCount !== a.abnormalCount) {
        return b.abnormalCount - a.abnormalCount;
      }
      return b.maxAbnormalDuration - a.maxAbnormalDuration;
    });
}

function buildAbnormalDurationSeriesFromIntervals(
  intervalRows,
  groupBy,
  queryStartDate,
  queryEndDate,
) {
  const seriesMap = new Map();
  const asinMetaMap = new Map();

  intervalRows.forEach((row) => {
    const asin = row.asin || row.asin_key || `ASIN-${row.asin_id || '-'}`;
    const metaKey = `${row.asin_id || asin}|${row.country || ''}`;
    if (!asinMetaMap.has(metaKey)) {
      asinMetaMap.set(metaKey, {
        asinId: row.asin_id,
        asin,
        country: row.country || '',
      });
    }

    const intervalStart = parseDateTimeInput(row.interval_start);
    const intervalEnd =
      parseDateTimeInput(row.interval_end) || queryEndDate || new Date();
    if (!intervalStart || !intervalEnd) {
      return;
    }

    const effectiveStart = new Date(
      Math.max(
        intervalStart.getTime(),
        queryStartDate ? queryStartDate.getTime() : intervalStart.getTime(),
      ),
    );
    const effectiveEnd = new Date(
      Math.min(
        intervalEnd.getTime(),
        queryEndDate ? queryEndDate.getTime() : intervalEnd.getTime(),
      ),
    );
    if (effectiveEnd <= effectiveStart) {
      return;
    }

    let cursor = new Date(effectiveStart);
    while (cursor < effectiveEnd) {
      const bucketStart = floorDateToGranularity(cursor, groupBy);
      const bucketEnd = addGranularity(bucketStart, groupBy, 1);
      const overlapHours = calculateOverlapHours(
        bucketStart,
        bucketEnd,
        effectiveStart,
        effectiveEnd,
      );
      if (overlapHours <= 0) {
        cursor = bucketEnd;
        continue;
      }

      const timePeriod = formatDateToGranularityText(bucketStart, groupBy);
      const dataKey = `${timePeriod}|${metaKey}`;
      if (!seriesMap.has(dataKey)) {
        seriesMap.set(dataKey, {
          timePeriod,
          asinId: row.asin_id,
          asin,
          country: row.country || '',
          abnormalDuration: 0,
          totalDuration: 0,
          abnormalRatio: 0,
          brokenCount: 0,
          totalChecks: 0,
        });
      }

      const item = seriesMap.get(dataKey);
      item.totalDuration += overlapHours;
      item.totalChecks += 1;
      if (Number(row.is_broken) === 1) {
        item.abnormalDuration += overlapHours;
        item.brokenCount += 1;
      }
      cursor = bucketEnd;
    }
  });

  const timePeriods = buildTimeSeriesPeriods(
    queryStartDate,
    queryEndDate,
    groupBy,
  );
  const filled = [];

  asinMetaMap.forEach((meta, metaKey) => {
    timePeriods.forEach((timePeriod) => {
      const dataKey = `${timePeriod}|${metaKey}`;
      if (seriesMap.has(dataKey)) {
        const current = seriesMap.get(dataKey);
        const totalDuration = Number(current.totalDuration.toFixed(4));
        const abnormalDuration = Number(current.abnormalDuration.toFixed(4));
        filled.push({
          ...current,
          totalDuration,
          abnormalDuration,
          abnormalRatio:
            totalDuration > 0
              ? Number(((abnormalDuration / totalDuration) * 100).toFixed(2))
              : 0,
        });
        return;
      }

      const { bucketStart, bucketEnd } = getBucketRangeByPeriod(
        timePeriod,
        groupBy,
      );
      const totalDuration =
        bucketStart && bucketEnd && queryStartDate && queryEndDate
          ? Number(
              calculateOverlapHours(
                bucketStart,
                bucketEnd,
                queryStartDate,
                queryEndDate,
              ).toFixed(4),
            )
          : 0;

      filled.push({
        timePeriod,
        asinId: meta.asinId,
        asin: meta.asin,
        country: meta.country,
        abnormalDuration: 0,
        totalDuration,
        abnormalRatio: 0,
        brokenCount: 0,
        totalChecks: 0,
      });
    });
  });

  return filled.sort((left, right) => {
    const leftKey = `${left.timePeriod}|${left.country}|${
      left.asinId || left.asin
    }`;
    const rightKey = `${right.timePeriod}|${right.country}|${
      right.asinId || right.asin
    }`;
    return leftKey.localeCompare(rightKey);
  });
}

function buildQueryTimeRangeText(startTime, endTime) {
  const normalizedStart = String(startTime || '').trim();
  const normalizedEnd = String(endTime || '').trim();
  if (normalizedStart && normalizedEnd) {
    return `${normalizedStart} ~ ${normalizedEnd}`;
  }
  return normalizedStart || normalizedEnd || '-';
}

function buildPeriodSummaryGroupKey(country = '', site = '', brand = '') {
  return [country || '', site || '', brand || ''].join('|');
}

function createDurationMetricsAccumulator() {
  return {
    totalDurationHours: 0,
    abnormalDurationHours: 0,
    normalDurationHours: 0,
    peakDurationHours: 0,
    peakAbnormalDurationHours: 0,
    lowDurationHours: 0,
    lowAbnormalDurationHours: 0,
    totalChecks: 0,
    brokenCount: 0,
    asinMetrics: new Map(),
  };
}

function accumulateDurationMetrics(accumulator, row, bucketDurationHours) {
  if (!accumulator || !bucketDurationHours || bucketDurationHours <= 0) {
    return;
  }

  const totalChecks = Number(row?.total_checks ?? row?.check_count ?? 0);
  const brokenCount = Number(row?.broken_count ?? row?.brokenCount ?? 0);
  const abnormalRatio =
    totalChecks > 0 ? clampValue(brokenCount / totalChecks, 0, 1) : 0;
  const abnormalDurationHours = clampValue(
    bucketDurationHours * abnormalRatio,
    0,
    bucketDurationHours,
  );
  const normalDurationHours = Math.max(
    0,
    bucketDurationHours - abnormalDurationHours,
  );
  const isPeak = Number(row?.has_peak ?? row?.is_peak ?? 0) === 1;
  const asinKey = String(row?.asin_key || row?.asinKey || '').trim();

  accumulator.totalDurationHours += bucketDurationHours;
  accumulator.abnormalDurationHours += abnormalDurationHours;
  accumulator.normalDurationHours += normalDurationHours;
  accumulator.totalChecks += totalChecks;
  accumulator.brokenCount += brokenCount;

  if (isPeak) {
    accumulator.peakDurationHours += bucketDurationHours;
    accumulator.peakAbnormalDurationHours += abnormalDurationHours;
  } else {
    accumulator.lowDurationHours += bucketDurationHours;
    accumulator.lowAbnormalDurationHours += abnormalDurationHours;
  }

  if (!asinKey) {
    return;
  }

  if (!accumulator.asinMetrics.has(asinKey)) {
    accumulator.asinMetrics.set(asinKey, {
      totalDurationHours: 0,
      abnormalDurationHours: 0,
    });
  }

  const asinMetrics = accumulator.asinMetrics.get(asinKey);
  asinMetrics.totalDurationHours += bucketDurationHours;
  asinMetrics.abnormalDurationHours += abnormalDurationHours;
}

function finalizeDurationMetrics(accumulator) {
  const totalDurationHours = Number(accumulator.totalDurationHours.toFixed(4));
  const abnormalDurationHours = Number(
    accumulator.abnormalDurationHours.toFixed(4),
  );
  const normalDurationHours = Number(
    accumulator.normalDurationHours.toFixed(4),
  );
  const peakDurationHours = Number(accumulator.peakDurationHours.toFixed(4));
  const peakAbnormalDurationHours = Number(
    accumulator.peakAbnormalDurationHours.toFixed(4),
  );
  const lowDurationHours = Number(accumulator.lowDurationHours.toFixed(4));
  const lowAbnormalDurationHours = Number(
    accumulator.lowAbnormalDurationHours.toFixed(4),
  );

  let totalAsinsDedup = 0;
  let brokenAsinsDedup = 0;
  let sumAsinDurationRate = 0;

  accumulator.asinMetrics.forEach((asinMetrics) => {
    if (asinMetrics.totalDurationHours <= 0) {
      return;
    }
    totalAsinsDedup += 1;
    const asinDurationRate = clampValue(
      asinMetrics.abnormalDurationHours / asinMetrics.totalDurationHours,
      0,
      1,
    );
    sumAsinDurationRate += asinDurationRate;
    if (asinMetrics.abnormalDurationHours > 0) {
      brokenAsinsDedup += 1;
    }
  });

  const ratioAllAsin =
    totalAsinsDedup > 0
      ? Number(((sumAsinDurationRate / totalAsinsDedup) * 100).toFixed(4))
      : 0;
  const ratioAllTime =
    totalDurationHours > 0
      ? Number(((abnormalDurationHours / totalDurationHours) * 100).toFixed(4))
      : 0;
  const globalPeakRate =
    totalDurationHours > 0
      ? Number(
          ((peakAbnormalDurationHours / totalDurationHours) * 100).toFixed(4),
        )
      : 0;
  const globalLowRate =
    totalDurationHours > 0
      ? Number(
          ((lowAbnormalDurationHours / totalDurationHours) * 100).toFixed(4),
        )
      : 0;
  const ratioHigh =
    peakDurationHours > 0
      ? Number(
          ((peakAbnormalDurationHours / peakDurationHours) * 100).toFixed(4),
        )
      : 0;
  const ratioLow =
    lowDurationHours > 0
      ? Number(((lowAbnormalDurationHours / lowDurationHours) * 100).toFixed(4))
      : 0;

  return {
    totalDurationHours,
    abnormalDurationHours,
    normalDurationHours,
    peakDurationHours,
    peakAbnormalDurationHours,
    lowDurationHours,
    lowAbnormalDurationHours,
    ratioAllAsin,
    ratioAllTime,
    globalPeakRate,
    globalLowRate,
    ratioHigh,
    ratioLow,
    totalChecks: Number(accumulator.totalChecks || 0),
    brokenCount: Number(accumulator.brokenCount || 0),
    totalAsinsDedup,
    brokenAsinsDedup,
  };
}

function normalizeSqlDurationMetricRow(row = {}, extra = {}) {
  const totalDurationHours = Number(row.totalDurationHours || 0);
  const abnormalDurationHours = Number(row.abnormalDurationHours || 0);
  const normalDurationHours = Number(row.normalDurationHours || 0);
  const peakDurationHours = Number(row.peakDurationHours || 0);
  const peakAbnormalDurationHours = Number(row.peakAbnormalDurationHours || 0);
  const lowDurationHours = Number(row.lowDurationHours || 0);
  const lowAbnormalDurationHours = Number(row.lowAbnormalDurationHours || 0);
  const ratioAllAsin = Number(row.ratioAllAsin || 0);
  const ratioAllTime = Number(row.ratioAllTime || 0);
  const globalPeakRate = Number(row.globalPeakRate || 0);
  const globalLowRate = Number(row.globalLowRate || 0);
  const ratioHigh = Number(row.ratioHigh || 0);
  const ratioLow = Number(row.ratioLow || 0);
  const totalChecks = Number(row.totalChecks || 0);
  const brokenCount = Number(row.brokenCount || 0);
  const totalAsinsDedup = Number(row.totalAsinsDedup || 0);
  const brokenAsinsDedup = Number(row.brokenAsinsDedup || 0);

  return {
    ...extra,
    totalDurationHours,
    abnormalDurationHours,
    normalDurationHours,
    peakDurationHours,
    peakAbnormalDurationHours,
    lowDurationHours,
    lowAbnormalDurationHours,
    ratioAllAsin,
    ratioAllTime,
    globalPeakRate,
    globalLowRate,
    ratioHigh,
    ratioLow,
    totalChecks,
    brokenCount,
    totalAsinsDedup,
    brokenAsinsDedup,
    ratio_all_asin: ratioAllAsin,
    ratio_all_time: ratioAllTime,
    total_asins_dedup: totalAsinsDedup,
    broken_asins_dedup: brokenAsinsDedup,
  };
}

function getAggTargetPeriodSqlExpr(targetGranularity = 'day', alias = 'agg') {
  if (targetGranularity === 'hour') {
    return `DATE_FORMAT(${alias}.time_slot, '%Y-%m-%d %H:00:00')`;
  }
  if (targetGranularity === 'week') {
    return `CONCAT(SUBSTRING(YEARWEEK(${alias}.time_slot, 3), 1, 4), '-', LPAD(SUBSTRING(YEARWEEK(${alias}.time_slot, 3), 5), 2, '0'))`;
  }
  if (targetGranularity === 'month') {
    return `DATE_FORMAT(${alias}.time_slot, '%Y-%m')`;
  }
  return `DATE_FORMAT(${alias}.time_slot, '%Y-%m-%d')`;
}

function getAggSlotEndSqlExpr(sourceGranularity = 'hour', alias = 'agg') {
  if (sourceGranularity === 'month') {
    return `DATE_ADD(${alias}.time_slot, INTERVAL 1 MONTH)`;
  }
  if (sourceGranularity === 'day') {
    return `DATE_ADD(${alias}.time_slot, INTERVAL 1 DAY)`;
  }
  return `DATE_ADD(${alias}.time_slot, INTERVAL 1 HOUR)`;
}

function getAggBucketHoursSqlExpr(sourceGranularity = 'hour', alias = 'agg') {
  const slotEndExpr = getAggSlotEndSqlExpr(sourceGranularity, alias);
  return `GREATEST(
    0,
    TIMESTAMPDIFF(
      SECOND,
      GREATEST(${alias}.time_slot, CAST(? AS DATETIME)),
      LEAST(${slotEndExpr}, CAST(? AS DATETIME))
    ) / 3600
  )`;
}

function getDurationMetricsSqlSelect(prefix = '') {
  const qualifier = prefix ? `${prefix}.` : '';
  return `
    ROUND(SUM(${qualifier}total_duration_hours), 4) as totalDurationHours,
    ROUND(SUM(${qualifier}abnormal_duration_hours), 4) as abnormalDurationHours,
    ROUND(SUM(${qualifier}total_duration_hours) - SUM(${qualifier}abnormal_duration_hours), 4) as normalDurationHours,
    ROUND(SUM(${qualifier}peak_duration_hours), 4) as peakDurationHours,
    ROUND(SUM(${qualifier}peak_abnormal_duration_hours), 4) as peakAbnormalDurationHours,
    ROUND(SUM(${qualifier}low_duration_hours), 4) as lowDurationHours,
    ROUND(SUM(${qualifier}low_abnormal_duration_hours), 4) as lowAbnormalDurationHours,
    ROUND(
      COALESCE(AVG(CASE WHEN ${qualifier}total_duration_hours > 0 THEN ${qualifier}abnormal_duration_hours / ${qualifier}total_duration_hours ELSE NULL END), 0) * 100,
      4
    ) as ratioAllAsin,
    ROUND(
      CASE WHEN SUM(${qualifier}total_duration_hours) > 0 THEN SUM(${qualifier}abnormal_duration_hours) / SUM(${qualifier}total_duration_hours) * 100 ELSE 0 END,
      4
    ) as ratioAllTime,
    ROUND(
      CASE WHEN SUM(${qualifier}total_duration_hours) > 0 THEN SUM(${qualifier}peak_abnormal_duration_hours) / SUM(${qualifier}total_duration_hours) * 100 ELSE 0 END,
      4
    ) as globalPeakRate,
    ROUND(
      CASE WHEN SUM(${qualifier}total_duration_hours) > 0 THEN SUM(${qualifier}low_abnormal_duration_hours) / SUM(${qualifier}total_duration_hours) * 100 ELSE 0 END,
      4
    ) as globalLowRate,
    ROUND(
      CASE WHEN SUM(${qualifier}peak_duration_hours) > 0 THEN SUM(${qualifier}peak_abnormal_duration_hours) / SUM(${qualifier}peak_duration_hours) * 100 ELSE 0 END,
      4
    ) as ratioHigh,
    ROUND(
      CASE WHEN SUM(${qualifier}low_duration_hours) > 0 THEN SUM(${qualifier}low_abnormal_duration_hours) / SUM(${qualifier}low_duration_hours) * 100 ELSE 0 END,
      4
    ) as ratioLow,
    SUM(${qualifier}total_checks) as totalChecks,
    SUM(${qualifier}broken_count) as brokenCount,
    COUNT(*) as totalAsinsDedup,
    SUM(CASE WHEN ${qualifier}abnormal_duration_hours > 0 THEN 1 ELSE 0 END) as brokenAsinsDedup
  `;
}

function getAggDurationCtesSql(baseSql) {
  return `
    WITH base AS (
      ${baseSql}
    ),
    asin_metrics AS (
      SELECT
        base.group_key,
        base.group_label,
        base.asin_key,
        SUM(base.bucket_hours) as total_duration_hours,
        SUM(base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END) as abnormal_duration_hours,
        SUM(CASE WHEN base.has_peak = 1 THEN base.bucket_hours ELSE 0 END) as peak_duration_hours,
        SUM(CASE WHEN base.has_peak = 1 THEN base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END ELSE 0 END) as peak_abnormal_duration_hours,
        SUM(CASE WHEN base.has_peak = 0 THEN base.bucket_hours ELSE 0 END) as low_duration_hours,
        SUM(CASE WHEN base.has_peak = 0 THEN base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END ELSE 0 END) as low_abnormal_duration_hours,
        SUM(base.check_count) as total_checks,
        SUM(base.broken_count) as broken_count
      FROM base
      WHERE base.bucket_hours > 0
      GROUP BY base.group_key, base.group_label, base.asin_key
    )
  `;
}

function getHistoryCheckResultLength(entry = {}) {
  if (!entry || entry.checkResult === undefined || entry.checkResult === null) {
    return 0;
  }

  try {
    return JSON.stringify(entry.checkResult).length;
  } catch (error) {
    return -1;
  }
}

function summarizeHistoryEntry(entry = {}) {
  return {
    checkType: entry.checkType || 'GROUP',
    country: entry.country || null,
    variantGroupId: entry.variantGroupId || null,
    asinId: entry.asinId || null,
    asinCode: entry.asinCode || null,
    checkResultLength: getHistoryCheckResultLength(entry),
  };
}

function summarizeHistoryEntries(entries = []) {
  const summary = {
    totalEntries: 0,
    groupEntries: 0,
    asinEntries: 0,
    maxCheckResultLength: 0,
  };

  entries.forEach((entry) => {
    summary.totalEntries += 1;
    if (entry?.checkType === 'ASIN') {
      summary.asinEntries += 1;
    } else {
      summary.groupEntries += 1;
    }
    summary.maxCheckResultLength = Math.max(
      summary.maxCheckResultLength,
      Math.max(0, getHistoryCheckResultLength(entry)),
    );
  });

  return summary;
}

class MonitorHistory {
  static getInsertSql() {
    return `INSERT INTO monitor_history
       (variant_group_id, variant_group_name, asin_id, asin_code, asin_name, site_snapshot, brand_snapshot, check_type, country, is_broken, check_time, check_result)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  }

  static buildInsertParams(data = {}) {
    return [
      data.variantGroupId || null,
      data.variantGroupName || null,
      data.asinId || null,
      data.asinCode || null,
      data.asinName || null,
      data.siteSnapshot || null,
      data.brandSnapshot || null,
      data.checkType || 'GROUP',
      data.country || null,
      data.isBroken ? 1 : 0,
      data.checkTime || new Date(),
      data.checkResult ? JSON.stringify(data.checkResult) : null,
    ];
  }

  static invalidateCaches() {
    cacheService.deleteByPrefix('monitorHistoryCount:');
    void cacheService.deleteByPrefixAsync('monitorHistoryCount:');
    cacheService.deleteByPrefix('statusChangesCount:');
    void cacheService.deleteByPrefixAsync('statusChangesCount:');

    [
      'statisticsByTime:',
      'allCountriesSummary:',
      'regionSummary:',
      'periodSummary:',
      'asinStatisticsByCountry:',
      'asinStatisticsByVariantGroup:',
    ].forEach((prefix) => {
      void analyticsCacheService.deleteByPrefix(prefix);
      void analyticsCacheService.deleteByPrefix(`latest:${prefix}`);
    });
  }

  // 查询监控历史列表
  static async findAll(params = {}) {
    const {
      variantGroupId = '',
      asinId = '',
      asin = '',
      variantGroupName = '',
      asinName = '',
      asinType = '',
      country = '',
      checkType = '',
      isBroken = '',
      startTime = '',
      endTime = '',
      current = 1,
      pageSize = 10,
      skipCount = false,
    } = params;
    const normalizedAsinType = asinType ? String(asinType).trim() : '';
    const normalizedCheckType = checkType ? String(checkType).trim() : '';

    let sql = `
      SELECT
        mh.id,
        mh.variant_group_id,
        mh.asin_id,
        mh.check_type,
        mh.country,
        mh.is_broken,
        mh.check_time,
        mh.check_result,
        mh.notification_sent,
        mh.create_time,
        COALESCE(mh.variant_group_name, vg.name) as variant_group_name,
        COALESCE(mh.asin_code, a.asin) as asin,
        COALESCE(mh.asin_name, a.name) as asin_name,
        a.asin_type as asin_type
      FROM monitor_history mh
      LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
      LEFT JOIN asins a ON a.id = mh.asin_id
      WHERE 1=1
    `;
    const conditions = [];

    if (variantGroupId) {
      sql += ` AND mh.variant_group_id = ?`;
      conditions.push(variantGroupId);
    }

    if (asinId) {
      sql += ` AND mh.asin_id = ?`;
      conditions.push(asinId);
    }

    if (asin) {
      // 支持多ASIN查询：如果asin是数组，使用IN查询；否则使用LIKE查询（向后兼容）
      if (Array.isArray(asin) && asin.length > 0) {
        const placeholders = asin.map(() => '?').join(',');
        sql += ` AND (COALESCE(mh.asin_code, a.asin) IN (${placeholders}))`;
        conditions.push(...asin);
      } else if (typeof asin === 'string') {
        // 优先在快照字段中搜索，如果没有则搜索关联表
        sql += ` AND (COALESCE(mh.asin_code, a.asin) LIKE ?)`;
        conditions.push(`%${asin}%`);
      }
    }

    if (variantGroupName) {
      sql += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
      conditions.push(`%${variantGroupName}%`);
    }

    if (asinName) {
      sql += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
      conditions.push(`%${asinName}%`);
    }

    if (normalizedAsinType) {
      if (normalizedAsinType === '1' || normalizedAsinType === 'MAIN_LINK') {
        sql += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
      } else if (
        normalizedAsinType === '2' ||
        normalizedAsinType === 'SUB_REVIEW'
      ) {
        sql += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
      } else {
        sql += ` AND a.asin_type = ?`;
        conditions.push(normalizedAsinType);
      }
    }

    if (country) {
      if (country === 'EU') {
        // EU汇总：包含所有欧洲国家
        sql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        sql += ` AND mh.country = ?`;
        conditions.push(country);
      }
    }

    if (normalizedCheckType) {
      sql += ` AND mh.check_type = ?`;
      conditions.push(normalizedCheckType);
    }

    if (isBroken !== '') {
      sql += ` AND mh.is_broken = ?`;
      conditions.push(isBroken === '1' || isBroken === 1 ? 1 : 0);
    }

    if (startTime) {
      sql += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    let total = null;
    if (!skipCount) {
      const countKey = `monitorHistoryCount:${variantGroupId || 'ALL'}:${
        asinId || 'ALL'
      }:${asin || 'ALL'}:${variantGroupName || 'ALL'}:${asinName || 'ALL'}:${
        normalizedAsinType || 'ALL'
      }:${country || 'ALL'}:${normalizedCheckType || 'ALL'}:${
        isBroken || 'ALL'
      }:${startTime || 'ALL'}:${endTime || 'ALL'}`;
      total = await cacheService.getAsync(countKey);
      if (total === null) {
        // COUNT查询必须和列表查询保持同样的筛选语义，否则分页总数可能不准确
        let countSql = `SELECT COUNT(*) as total FROM monitor_history mh`;
        if (variantGroupName) {
          countSql += ` LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id`;
        }
        if (asin || asinName || normalizedAsinType) {
          countSql += ` LEFT JOIN asins a ON a.id = mh.asin_id`;
        }
        countSql += ` WHERE 1=1`;
        const countConditions = [];

        if (variantGroupId) {
          countSql += ` AND mh.variant_group_id = ?`;
          countConditions.push(variantGroupId);
        }

        if (asinId) {
          countSql += ` AND mh.asin_id = ?`;
          countConditions.push(asinId);
        }

        if (asin) {
          // 与列表查询保持一致：优先快照字段，缺失时回退到关联表
          if (Array.isArray(asin) && asin.length > 0) {
            const placeholders = asin.map(() => '?').join(',');
            countSql += ` AND (COALESCE(mh.asin_code, a.asin) IN (${placeholders}))`;
            countConditions.push(...asin);
          } else if (typeof asin === 'string') {
            countSql += ` AND (COALESCE(mh.asin_code, a.asin) LIKE ?)`;
            countConditions.push(`%${asin}%`);
          }
        }

        if (variantGroupName) {
          countSql += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
          countConditions.push(`%${variantGroupName}%`);
        }

        if (asinName) {
          countSql += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
          countConditions.push(`%${asinName}%`);
        }

        if (normalizedAsinType) {
          if (
            normalizedAsinType === '1' ||
            normalizedAsinType === 'MAIN_LINK'
          ) {
            countSql += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
          } else if (
            normalizedAsinType === '2' ||
            normalizedAsinType === 'SUB_REVIEW'
          ) {
            countSql += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
          } else {
            countSql += ` AND a.asin_type = ?`;
            countConditions.push(normalizedAsinType);
          }
        }

        if (country) {
          if (country === 'EU') {
            countSql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
          } else {
            countSql += ` AND mh.country = ?`;
            countConditions.push(country);
          }
        }

        if (normalizedCheckType) {
          countSql += ` AND mh.check_type = ?`;
          countConditions.push(normalizedCheckType);
        }

        if (isBroken !== '') {
          countSql += ` AND mh.is_broken = ?`;
          countConditions.push(isBroken === '1' || isBroken === 1 ? 1 : 0);
        }

        if (startTime) {
          countSql += ` AND mh.check_time >= ?`;
          countConditions.push(startTime);
        }

        if (endTime) {
          countSql += ` AND mh.check_time <= ?`;
          countConditions.push(endTime);
        }

        const countResult = await query(countSql, countConditions);
        total = countResult[0]?.total || 0;
        await cacheService.setAsync(countKey, total, 60 * 1000);
      } else {
        logger.info('MonitorHistory.findAll 使用缓存总数:', countKey);
      }
    }

    // 分页 - LIMIT 和 OFFSET 不能使用参数绑定，必须直接拼接（确保是整数）
    const offset = (Number(current) - 1) * Number(pageSize);
    const limit = Number(pageSize);
    sql += ` ORDER BY mh.check_time DESC, mh.id DESC LIMIT ${limit} OFFSET ${offset}`;

    const list = await query(sql, conditions);

    // 转换字段名：数据库下划线命名 -> 前端驼峰命名
    const formattedList = list.map((item) => ({
      ...item,
      checkTime: item.check_time,
      checkType: item.check_type,
      isBroken: item.is_broken,
      checkResult: item.check_result,
      notificationSent: item.notification_sent,
      variantGroupName: item.variant_group_name,
      asinName: item.asin_name,
      asinType: item.asin_type,
      createTime: item.create_time,
    }));

    return {
      list: formattedList,
      total: skipCount ? null : total,
      current: Number(current),
      pageSize: Number(pageSize),
    };
  }

  // 根据ID查询监控历史
  static async findById(id) {
    const [history] = await query(
      `SELECT
        mh.id,
        mh.variant_group_id,
        mh.asin_id,
        mh.check_type,
        mh.country,
        mh.is_broken,
        mh.check_time,
        mh.check_result,
        mh.notification_sent,
        mh.create_time,
        COALESCE(mh.variant_group_name, vg.name) as variant_group_name,
        COALESCE(mh.asin_code, a.asin) as asin,
        COALESCE(mh.asin_name, a.name) as asin_name,
        a.asin_type as asin_type
      FROM monitor_history mh
      LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
      LEFT JOIN asins a ON a.id = mh.asin_id
      WHERE mh.id = ?`,
      [id],
    );

    if (history) {
      // 转换字段名：数据库下划线命名 -> 前端驼峰命名
      return {
        ...history,
        checkTime: history.check_time,
        checkType: history.check_type,
        isBroken: history.is_broken,
        checkResult: history.check_result,
        notificationSent: history.notification_sent,
        variantGroupName: history.variant_group_name,
        asinName: history.asin_name,
        asinType: history.asin_type,
        createTime: history.create_time,
      };
    }
    return history;
  }

  // 创建监控历史记录
  static async create(data) {
    const result = await query(
      MonitorHistory.getInsertSql(),
      MonitorHistory.buildInsertParams(data),
    );

    MonitorHistory.invalidateCaches();
    return this.findById(result.insertId);
  }

  static async bulkCreate(entries = []) {
    if (!Array.isArray(entries) || entries.length === 0) {
      return {
        insertedCount: 0,
        failedCount: 0,
      };
    }

    const placeholders = [];
    const values = [];
    for (const entry of entries) {
      placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      values.push(...MonitorHistory.buildInsertParams(entry));
    }

    const sql = `INSERT INTO monitor_history
      (variant_group_id, variant_group_name, asin_id, asin_code, asin_name, site_snapshot, brand_snapshot, check_type, country, is_broken, check_time, check_result)
      VALUES ${placeholders.join(', ')}`;

    try {
      await query(sql, values);
      MonitorHistory.invalidateCaches();
      return {
        insertedCount: entries.length,
        failedCount: 0,
      };
    } catch (error) {
      logger.warn('[监控历史] 批量写入失败，降级为逐条写入', {
        message: error.message,
        batch: summarizeHistoryEntries(entries),
      });
    }

    let insertedCount = 0;
    let failedCount = 0;

    for (const entry of entries) {
      try {
        await query(
          MonitorHistory.getInsertSql(),
          MonitorHistory.buildInsertParams(entry),
        );
        insertedCount += 1;
      } catch (singleError) {
        failedCount += 1;
        logger.error('[监控历史] 单条写入失败', {
          message: singleError.message,
          entry: summarizeHistoryEntry(entry),
        });
      }
    }

    if (insertedCount > 0) {
      MonitorHistory.invalidateCaches();
    }

    if (failedCount > 0) {
      logger.error('[监控历史] 逐条写入后仍有失败记录', {
        insertedCount,
        failedCount,
        totalEntries: entries.length,
      });
    }

    return {
      insertedCount,
      failedCount,
    };
  }

  // 获取统计信息
  static async getStatistics(params = {}) {
    const {
      variantGroupId = '',
      asinId = '',
      country = '',
      checkType = '',
      startTime = '',
      endTime = '',
    } = params;

    const startDate = parseDateTimeInput(startTime);
    const endDate = parseDateTimeInput(endTime);
    // Probing the historical group index adds overhead for short queries.
    const useIndexedAsinRange =
      checkType === 'ASIN' &&
      !variantGroupId &&
      !asinId &&
      !country &&
      startDate &&
      endDate &&
      endDate.getTime() - startDate.getTime() >= 14 * 24 * 60 * 60 * 1000;
    let groupCountSql = 'COUNT(DISTINCT variant_group_id)';
    if (useIndexedAsinRange) {
      // The range index covers the other metrics. Probe each historical group
      // for one matching row to avoid fetching a group ID for every check.
      groupCountSql = `(
        SELECT COUNT(*)
        FROM (
          SELECT DISTINCT variant_group_id
          FROM monitor_history
          WHERE variant_group_id IS NOT NULL
        ) AS history_groups
        WHERE (
          SELECT /*+ JOIN_INDEX(group_history idx_variant_group_time_asin_broken) */ 1
          FROM monitor_history group_history
          WHERE group_history.variant_group_id = history_groups.variant_group_id
            AND group_history.check_time >= ?
            AND group_history.check_time <= ?
            AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
              'group_history.check_type',
              'group_history.asin_id',
              'group_history.asin_code',
            )}
          LIMIT 1
        ) IS NOT NULL
      )`;
    }
    const rangeIndexHint = useIndexedAsinRange
      ? '/*+ JOIN_INDEX(monitor_history idx_check_type_time_country_asin_broken) */'
      : '';
    let sql = `
      SELECT ${rangeIndexHint}
        COUNT(*) as total_checks,
        SUM(CASE WHEN is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
        SUM(CASE WHEN is_broken = 0 THEN 1 ELSE 0 END) as normal_count,
        ${groupCountSql} as group_count,
        COUNT(DISTINCT asin_id) as asin_count
      FROM monitor_history
      WHERE 1=1
    `;
    const conditions = useIndexedAsinRange ? [startTime, endTime] : [];

    if (variantGroupId) {
      sql += ` AND variant_group_id = ?`;
      conditions.push(variantGroupId);
    }

    if (asinId) {
      sql += ` AND asin_id = ?`;
      conditions.push(asinId);
    }

    if (country) {
      if (country === 'EU') {
        // EU汇总：包含所有欧洲国家
        sql += ` AND country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        sql += ` AND country = ?`;
        conditions.push(country);
      }
    }

    if (checkType) {
      if (checkType === 'ASIN') {
        sql += ` AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
          'check_type',
          'asin_id',
          'asin_code',
        )}`;
      } else {
        sql += ` AND check_type = ?`;
        conditions.push(checkType);
      }
    }

    if (startTime) {
      sql += ` AND check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ` AND check_time <= ?`;
      conditions.push(endTime);
    }

    const [result] = await query(sql, conditions);
    const response = {
      totalChecks: result?.total_checks || 0,
      brokenCount: result?.broken_count || 0,
      normalCount: result?.normal_count || 0,
      groupCount: result?.group_count || 0,
      asinCount: result?.asin_count || 0,
      totalDurationHours: 0,
      abnormalDurationHours: 0,
      normalDurationHours: 0,
      ratioAllAsin: 0,
      ratioAllTime: 0,
    };

    if (checkType === 'GROUP') {
      return response;
    }

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      'day',
      startTime,
      endTime,
    );
    let durationMetrics = null;
    const canUseAggDuration =
      !variantGroupId &&
      !asinId &&
      (checkType === 'ASIN' || !checkType) &&
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (canUseAggDuration) {
      try {
        durationMetrics = await MonitorHistory.getAllCountriesSummaryFromAgg({
          country,
          startTime,
          endTime,
          timeSlotGranularity: 'day',
          sourceGranularity,
        });
      } catch (error) {
        logger.warn(
          '[统计查询] getStatistics 聚合表时长汇总失败，回退原始表',
          error?.message || error,
        );
        durationMetrics = null;
      }
    }

    if (!durationMetrics) {
      const sourceConfig =
        MonitorHistory.getDurationSourceConfig(sourceGranularity);
      const queryStartDate = parseDateTimeInput(startTime);
      const queryEndDate = parseDateTimeInput(endTime);
      const isPeakCase = MonitorHistory.getPeakHourCase(
        'mh.country',
        'mh.check_time',
      );

      let durationSql = `
      SELECT
        DATE_FORMAT(${sourceConfig.rawSlotExpr}, '${sourceConfig.rawSlotFormat}') as slot_period,
        mh.country,
        COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id)) as asin_key,
        COUNT(*) as total_checks,
        SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
        MAX(${isPeakCase}) as has_peak
      FROM monitor_history mh
      WHERE 1=1
    `;
      const durationConditions = [];

      if (variantGroupId) {
        durationSql += ` AND mh.variant_group_id = ?`;
        durationConditions.push(variantGroupId);
      }

      if (asinId) {
        durationSql += ` AND mh.asin_id = ?`;
        durationConditions.push(asinId);
      }

      if (country) {
        if (country === 'EU') {
          durationSql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
        } else {
          durationSql += ` AND mh.country = ?`;
          durationConditions.push(country);
        }
      }

      if (startTime) {
        durationSql += ` AND mh.check_time >= ?`;
        durationConditions.push(startTime);
      }

      if (endTime) {
        durationSql += ` AND mh.check_time <= ?`;
        durationConditions.push(endTime);
      }

      durationSql += ` AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
        'mh.check_type',
        'mh.asin_id',
        'mh.asin_code',
      )}`;
      durationSql += `
      GROUP BY
        ${sourceConfig.rawSlotExpr},
        mh.country,
        COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id))
    `;

      const durationRows = await query(durationSql, durationConditions);
      const [rawDurationMetrics = {}] = MonitorHistory.buildDurationRowsByGroup(
        durationRows,
        {
          sourceGranularity,
          targetGranularity: sourceGranularity,
          queryStartDate,
          queryEndDate,
          buildGroupKey: () => 'overall',
          buildGroupMeta: () => ({}),
        },
      );
      durationMetrics = rawDurationMetrics;
    }

    return {
      ...response,
      totalDurationHours: durationMetrics.totalDurationHours || 0,
      abnormalDurationHours: durationMetrics.abnormalDurationHours || 0,
      normalDurationHours: durationMetrics.normalDurationHours || 0,
      ratioAllAsin: durationMetrics.ratioAllAsin || 0,
      ratioAllTime: durationMetrics.ratioAllTime || 0,
    };
  }

  static getStatisticsByTimeGroupConfig(groupBy = 'day') {
    if (groupBy === 'hour') {
      return {
        rawPeriodExpr: 'DATE_FORMAT(check_time, "%Y-%m-%d %H:00:00")',
        aggPeriodExpr: "DATE_FORMAT(agg.time_slot, '%Y-%m-%d %H:00:00')",
        aggGranularity: 'hour',
        slotWhereFormat: '%Y-%m-%d %H:00:00',
      };
    }
    if (groupBy === 'week') {
      return {
        rawPeriodExpr: 'DATE_FORMAT(check_time, "%Y-%u")',
        aggPeriodExpr: "DATE_FORMAT(agg.time_slot, '%Y-%u')",
        aggGranularity: 'day',
        slotWhereFormat: '%Y-%m-%d 00:00:00',
      };
    }
    if (groupBy === 'month') {
      return {
        rawPeriodExpr: 'DATE_FORMAT(check_time, "%Y-%m")',
        aggPeriodExpr: "DATE_FORMAT(agg.time_slot, '%Y-%m')",
        aggGranularity: 'day',
        slotWhereFormat: '%Y-%m-%d 00:00:00',
      };
    }
    return {
      rawPeriodExpr: 'DATE_FORMAT(check_time, "%Y-%m-%d")',
      aggPeriodExpr: "DATE_FORMAT(agg.time_slot, '%Y-%m-%d')",
      aggGranularity: 'day',
      slotWhereFormat: '%Y-%m-%d 00:00:00',
    };
  }

  // Analytics 统一统计全部 ASIN 历史：
  // 只要是 ASIN 检查，且存在 asin_id 或 asin_code 其一即可纳入
  static getAnalyticsAsinHistoryFilter(
    checkTypeField = 'check_type',
    asinIdField = 'asin_id',
    asinCodeField = 'asin_code',
  ) {
    return `(
      ${checkTypeField} = 'ASIN'
      AND (
        ${asinIdField} IS NOT NULL
        OR NULLIF(${asinCodeField}, '') IS NOT NULL
      )
    )`;
  }

  static getDurationSourceGranularity(
    targetGranularity = 'day',
    startTime = '',
    endTime = '',
  ) {
    if (targetGranularity === 'hour') {
      return 'hour';
    }
    if (targetGranularity === 'month') {
      return 'month';
    }
    if (targetGranularity === 'week') {
      return 'day';
    }

    const startDate = parseDateTimeInput(startTime);
    const endDate = parseDateTimeInput(endTime);
    if (!startDate || !endDate || endDate < startDate) {
      return 'hour';
    }

    const diffHours =
      (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60);
    return diffHours <= 31 * 24 ? 'hour' : 'day';
  }

  static getDurationSourceConfig(sourceGranularity = 'hour') {
    if (sourceGranularity === 'month') {
      return {
        sourceGranularity: 'month',
        rawSlotExpr:
          "TIMESTAMP(DATE_FORMAT(mh.check_time, '%Y-%m-01 00:00:00'))",
        rawSlotFormat: '%Y-%m',
        aggSlotFormat: '%Y-%m',
        slotWhereFormat: '%Y-%m-01 00:00:00',
      };
    }

    if (sourceGranularity === 'day') {
      return {
        sourceGranularity: 'day',
        rawSlotExpr: 'mh.day_ts',
        rawSlotFormat: '%Y-%m-%d',
        aggSlotFormat: '%Y-%m-%d',
        slotWhereFormat: '%Y-%m-%d 00:00:00',
      };
    }

    return {
      sourceGranularity: 'hour',
      rawSlotExpr: 'mh.hour_ts',
      rawSlotFormat: '%Y-%m-%d %H:00:00',
      aggSlotFormat: '%Y-%m-%d %H:00:00',
      slotWhereFormat: '%Y-%m-%d %H:00:00',
    };
  }

  static formatSlotToTargetPeriod(slotPeriod, targetGranularity = 'day') {
    const parsed = parseDateTimeInput(slotPeriod);
    if (!parsed) {
      return '';
    }

    if (targetGranularity === 'hour') {
      return formatDateToHourText(parsed);
    }
    if (targetGranularity === 'day') {
      return formatDateToDayText(parsed);
    }
    if (targetGranularity === 'week') {
      return formatISOWeekTextFromDate(parsed);
    }
    if (targetGranularity === 'month') {
      return formatDateToMonthText(parsed);
    }
    return formatDateToDayText(parsed);
  }

  static getDurationBucketHours(
    slotPeriod,
    sourceGranularity,
    queryStartDate,
    queryEndDate,
  ) {
    const { bucketStart, bucketEnd } = getBucketRangeByPeriod(
      slotPeriod,
      sourceGranularity,
    );
    if (!bucketStart || !bucketEnd) {
      return 0;
    }

    if (queryStartDate && queryEndDate) {
      return clampValue(
        calculateOverlapHours(
          bucketStart,
          bucketEnd,
          queryStartDate,
          queryEndDate,
        ),
        0,
        Number.MAX_VALUE,
      );
    }

    return clampValue(
      (bucketEnd.getTime() - bucketStart.getTime()) / (1000 * 60 * 60),
      0,
      Number.MAX_VALUE,
    );
  }

  static buildDurationRowsByGroup(
    sourceRows = [],
    {
      sourceGranularity = 'hour',
      targetGranularity = 'day',
      queryStartDate = null,
      queryEndDate = null,
      buildGroupKey,
      buildGroupMeta,
    } = {},
  ) {
    const grouped = new Map();

    sourceRows.forEach((row) => {
      const slotPeriod = String(row?.slot_period || '').trim();
      if (!slotPeriod) {
        return;
      }

      const bucketDurationHours = MonitorHistory.getDurationBucketHours(
        slotPeriod,
        sourceGranularity,
        queryStartDate,
        queryEndDate,
      );
      if (bucketDurationHours <= 0) {
        return;
      }

      const targetPeriod = MonitorHistory.formatSlotToTargetPeriod(
        slotPeriod,
        targetGranularity,
      );
      const groupKey = buildGroupKey(targetPeriod, row);
      if (!groupKey) {
        return;
      }

      if (!grouped.has(groupKey)) {
        grouped.set(groupKey, {
          meta: buildGroupMeta(targetPeriod, row),
          accumulator: createDurationMetricsAccumulator(),
        });
      }

      const item = grouped.get(groupKey);
      accumulateDurationMetrics(item.accumulator, row, bucketDurationHours);
    });

    return Array.from(grouped.values()).map((item) => {
      const metrics = finalizeDurationMetrics(item.accumulator);
      return {
        ...item.meta,
        ...metrics,
        ratio_all_asin: metrics.ratioAllAsin,
        ratio_all_time: metrics.ratioAllTime,
        total_asins_dedup: metrics.totalAsinsDedup,
        broken_asins_dedup: metrics.brokenAsinsDedup,
      };
    });
  }

  static async getDurationSourceRowsFromAgg(params = {}) {
    const {
      startTime = '',
      endTime = '',
      sourceGranularity = 'hour',
      country = '',
      site = '',
      brand = '',
      withDimensions = false,
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const useDimAgg = withDimensions || Boolean(site || brand);
    const aggTable = useDimAgg
      ? 'monitor_history_agg_dim'
      : 'monitor_history_agg';

    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      aggTable,
      sourceGranularity,
      startTime,
      endTime,
      { country },
    );
    if (!isCovered) {
      throw new Error(`聚合表覆盖不足，回退原始表: ${aggTable}`);
    }

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [sourceGranularity];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ` AND agg.country = ?`;
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    if (useDimAgg && site) {
      whereClause += ` AND agg.site = ?`;
      conditions.push(site);
    }

    if (useDimAgg && brand) {
      whereClause += ` AND agg.brand = ?`;
      conditions.push(brand);
    }

    const sql = `
      SELECT
        DATE_FORMAT(agg.time_slot, '${config.aggSlotFormat}') as slot_period,
        agg.country,
        ${useDimAgg ? 'agg.site' : "''"} as site,
        ${useDimAgg ? 'agg.brand' : "''"} as brand,
        agg.asin_key,
        agg.check_count as total_checks,
        agg.broken_count,
        agg.has_peak
      FROM ${aggTable} agg
      ${whereClause}
      ORDER BY agg.time_slot ASC, agg.country ASC, agg.asin_key ASC
    `;

    return await query(sql, conditions);
  }

  static async getDurationSourceRowsFromRaw(params = {}) {
    const {
      startTime = '',
      endTime = '',
      sourceGranularity = 'hour',
      country = '',
      site = '',
      brand = '',
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const isPeakCase = MonitorHistory.getPeakHourCase(
      'mh.country',
      'mh.check_time',
    );

    let whereClause = 'WHERE 1=1';
    const conditions = [];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ` AND mh.country = ?`;
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    if (site) {
      whereClause += ` AND mh.site_snapshot = ?`;
      conditions.push(site);
    }

    if (brand) {
      whereClause += ` AND mh.brand_snapshot = ?`;
      conditions.push(brand);
    }

    whereClause += ` AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
      'mh.check_type',
      'mh.asin_id',
      'mh.asin_code',
    )}`;

    const sql = `
      SELECT
        DATE_FORMAT(${config.rawSlotExpr}, '${config.rawSlotFormat}') as slot_period,
        mh.country,
        COALESCE(mh.site_snapshot, '') as site,
        COALESCE(mh.brand_snapshot, '') as brand,
        COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id)) as asin_key,
        COUNT(*) as total_checks,
        SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
        MAX(${isPeakCase}) as has_peak
      FROM monitor_history mh
      ${whereClause}
      AND (mh.asin_id IS NOT NULL OR NULLIF(mh.asin_code, '') IS NOT NULL)
      GROUP BY
        ${config.rawSlotExpr},
        mh.country,
        COALESCE(mh.site_snapshot, ''),
        COALESCE(mh.brand_snapshot, ''),
        COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id))
      ORDER BY ${config.rawSlotExpr} ASC, mh.country ASC
    `;

    return await query(sql, conditions);
  }

  static async getVariantGroupDurationSourceRowsFromRaw(params = {}) {
    const {
      startTime = '',
      endTime = '',
      sourceGranularity = 'hour',
      country = '',
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const isPeakCase = MonitorHistory.getPeakHourCase(
      'mh.country',
      'mh.check_time',
    );

    let whereClause = 'WHERE mh.variant_group_id IS NOT NULL';
    const conditions = [];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ` AND mh.country = ?`;
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    whereClause += ` AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
      'mh.check_type',
      'mh.asin_id',
      'mh.asin_code',
    )}`;

    const sql = `
      SELECT
        DATE_FORMAT(${config.rawSlotExpr}, '${config.rawSlotFormat}') as slot_period,
        mh.country,
        mh.variant_group_id,
        COALESCE(mh.variant_group_name, vg.name) as variant_group_name,
        COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id)) as asin_key,
        COUNT(*) as total_checks,
        SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
        MAX(${isPeakCase}) as has_peak
      FROM monitor_history mh
      LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
      ${whereClause}
      AND (mh.asin_id IS NOT NULL OR NULLIF(mh.asin_code, '') IS NOT NULL)
      GROUP BY
        ${config.rawSlotExpr},
        mh.country,
        mh.variant_group_id,
        COALESCE(mh.variant_group_name, vg.name),
        COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id))
      ORDER BY ${config.rawSlotExpr} ASC, mh.country ASC
    `;

    return await query(sql, conditions);
  }

  static async getStatisticsByTimeFromRaw(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      groupBy = 'day',
    } = params;
    const sourceGranularity =
      MonitorHistory.getRequestedSourceGranularity(params);
    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);
    const sourceRows = await MonitorHistory.getDurationSourceRowsFromRaw({
      startTime,
      endTime,
      sourceGranularity,
      country,
    });

    return MonitorHistory.buildDurationRowsByGroup(sourceRows, {
      sourceGranularity,
      targetGranularity: groupBy,
      queryStartDate,
      queryEndDate,
      buildGroupKey: (targetPeriod) => targetPeriod,
      buildGroupMeta: (targetPeriod) => ({
        time_period: targetPeriod,
      }),
    }).map((item) => ({
      ...item,
      total_asins: item.totalAsinsDedup,
      broken_asins: item.brokenAsinsDedup,
      asin_broken_rate: item.ratioAllAsin,
      normal_count: Math.max(0, item.totalChecks - item.brokenCount),
    }));
  }

  static async getStatisticsByTimeFromAgg(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      groupBy = 'day',
    } = params;
    const sourceGranularity =
      MonitorHistory.getRequestedSourceGranularity(params);
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      'monitor_history_agg',
      sourceGranularity,
      startTime,
      endTime,
      { country },
    );
    if (!isCovered) {
      throw new Error('聚合表覆盖不足，回退原始表: monitor_history_agg');
    }

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [
      startTime || '1000-01-01 00:00:00',
      endTime || '9999-12-31 23:59:59',
      sourceGranularity,
    ];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND agg.country = ?';
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    const targetPeriodExpr = getAggTargetPeriodSqlExpr(groupBy, 'agg');
    const bucketHoursExpr = getAggBucketHoursSqlExpr(sourceGranularity, 'agg');
    const baseSql = `
      SELECT
        ${targetPeriodExpr} as group_key,
        ${targetPeriodExpr} as group_label,
        agg.asin_key,
        agg.check_count,
        agg.broken_count,
        agg.has_peak,
        ${bucketHoursExpr} as bucket_hours
      FROM monitor_history_agg agg
      ${whereClause}
    `;

    const sql = `
      ${getAggDurationCtesSql(baseSql)}
      SELECT
        asin_metrics.group_label as time_period,
        ${getDurationMetricsSqlSelect('asin_metrics')}
      FROM asin_metrics
      GROUP BY asin_metrics.group_key, asin_metrics.group_label
      ORDER BY asin_metrics.group_key ASC
    `;
    const rows = await query(sql, conditions);

    return rows.map((row) => {
      const metrics = normalizeSqlDurationMetricRow(row, {
        time_period: row.time_period,
      });
      return {
        ...metrics,
        total_asins: metrics.totalAsinsDedup,
        broken_asins: metrics.brokenAsinsDedup,
        asin_broken_rate: metrics.ratioAllAsin,
        normal_count: Math.max(0, metrics.totalChecks - metrics.brokenCount),
      };
    });
  }

  // 按时间分组统计
  static async getStatisticsByTime(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      groupBy = 'day',
      includeMeta = false,
      sourceGranularityOverride = '',
    } = params;

    const cacheKey = `statisticsByTime:${ANALYTICS_CACHE_VERSION}:${country}:${startTime}:${endTime}:${groupBy}:${
      sourceGranularityOverride || 'auto'
    }`;
    const latestCacheKey = `statisticsByTime:${country}:${startTime}:${endTime}:${groupBy}:${
      sourceGranularityOverride || 'auto'
    }`;
    const ttlMs =
      Number(process.env.ANALYTICS_STATISTICS_BY_TIME_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      return resolveCachedAnalyticsResult(cached, includeMeta);
    }
    const busyContext = getAnalyticsBusyContext();
    const busyFallbackResult = await getBusyFallbackAnalyticsResult(
      latestCacheKey,
      includeMeta,
      busyContext,
    );
    if (busyFallbackResult) {
      logger.warn(
        `[统计查询] getStatisticsByTime busy fallback hit, country=${country}, groupBy=${groupBy}`,
      );
      return busyFallbackResult;
    }

    const sourceGranularity =
      MonitorHistory.getRequestedSourceGranularity(params);
    let list = null;
    let source = 'raw';
    const canUseDayAggFallback =
      sourceGranularity === 'hour' &&
      !sourceGranularityOverride &&
      groupBy === 'day' &&
      isFullDayAlignedRange(startTime, endTime);
    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        const isCovered = await MonitorHistory.isAggTableCoveringRange(
          'monitor_history_agg',
          sourceGranularity,
          startTime,
          endTime,
          { country },
        );
        if (!isCovered) {
          logger.info(
            '[统计查询] getStatisticsByTime 聚合表覆盖不足，回退备用数据源',
          );
        } else {
          list = await MonitorHistory.getStatisticsByTimeFromAgg(params);
          if (Array.isArray(list) && list.length === 0) {
            const hasRaw = await MonitorHistory.hasHistoryInRange(
              startTime,
              endTime,
            );
            if (hasRaw) {
              list = null;
            }
          } else {
            logger.info('[统计查询] getStatisticsByTime 使用聚合表');
            source = 'agg';
          }
        }
      } catch (error) {
        logger.warn(
          '[统计查询] getStatisticsByTime 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        list = null;
      }
    }

    if (
      list === null &&
      canUseDayAggFallback &&
      process.env.ANALYTICS_AGG_ENABLED !== '0'
    ) {
      try {
        const isDayAggCovered = await MonitorHistory.isAggTableCoveringRange(
          'monitor_history_agg',
          'day',
          startTime,
          endTime,
          { country },
        );
        if (isDayAggCovered) {
          list = await MonitorHistory.getStatisticsByTimeFromAgg({
            ...params,
            sourceGranularityOverride: 'day',
          });
          logger.info('[统计查询] getStatisticsByTime 使用日聚合兜底');
          source = 'agg:day-fallback';
        }
      } catch (error) {
        logger.warn(
          '[统计查询] getStatisticsByTime 日聚合兜底失败，回退原始表',
          error?.message || error,
        );
        list = null;
      }
    }

    if (list === null) {
      list = await MonitorHistory.getStatisticsByTimeFromRaw(params);
      source = 'raw';
    }

    const generatedAt = formatDateToSqlText(new Date());
    await storeAnalyticsResult(
      cacheKey,
      latestCacheKey,
      list,
      {
        source,
        generatedAt,
      },
      ttlMs,
    );
    return finalizeAnalyticsResult(list, {
      includeMeta,
      source,
      generatedAt,
    });
  }

  static getRequestedSourceGranularity(params = {}) {
    const {
      groupBy = 'day',
      startTime = '',
      endTime = '',
      sourceGranularityOverride = '',
    } = params;

    if (
      sourceGranularityOverride === 'hour' ||
      sourceGranularityOverride === 'day' ||
      sourceGranularityOverride === 'month'
    ) {
      return sourceGranularityOverride;
    }

    return MonitorHistory.getDurationSourceGranularity(
      groupBy,
      startTime,
      endTime,
    );
  }

  // 按国家分组统计
  static async getStatisticsByCountry(params = {}) {
    const { startTime = '', endTime = '' } = params;

    let sql = `
      SELECT
        country,
        COUNT(*) as total_checks,
        SUM(CASE WHEN is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
        SUM(CASE WHEN is_broken = 0 THEN 1 ELSE 0 END) as normal_count
      FROM monitor_history
      WHERE 1=1
    `;
    const conditions = [];

    if (startTime) {
      sql += ` AND check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ` AND check_time <= ?`;
      conditions.push(endTime);
    }

    sql += ` GROUP BY country ORDER BY country ASC`;

    const list = await query(sql, conditions);
    return list;
  }

  // 高峰期统计
  static async getPeakHoursStatistics(params = {}) {
    const {
      country = '',
      checkType = '',
      startTime = '',
      endTime = '',
    } = params;

    if (!country) {
      throw new Error('高峰期统计需要指定国家');
    }

    let peakBroken = 0;
    let peakTotal = 0;
    let offPeakBroken = 0;
    let offPeakTotal = 0;
    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);
    const sourceGranularity = 'hour';
    let sourceRows = null;

    const useAgg =
      checkType !== 'GROUP' &&
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        sourceRows = await MonitorHistory.getDurationSourceRowsFromAgg({
          startTime,
          endTime,
          sourceGranularity,
          country,
        });
      } catch (error) {
        logger.warn(
          '[统计查询] getPeakHoursStatistics 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        sourceRows = null;
      }
    }

    if (!Array.isArray(sourceRows)) {
      if (checkType === 'GROUP') {
        sourceRows = [];
      } else {
        sourceRows = await MonitorHistory.getDurationSourceRowsFromRaw({
          startTime,
          endTime,
          sourceGranularity,
          country,
        });
      }
    }

    const accumulator = createDurationMetricsAccumulator();
    sourceRows.forEach((row) => {
      const bucketDurationHours = MonitorHistory.getDurationBucketHours(
        row.slot_period,
        sourceGranularity,
        queryStartDate,
        queryEndDate,
      );
      if (bucketDurationHours <= 0) {
        return;
      }

      accumulateDurationMetrics(accumulator, row, bucketDurationHours);

      const totalChecks = Number(row.total_checks || 0);
      const brokenCount = Number(row.broken_count || 0);
      if (Number(row.has_peak || 0) === 1) {
        peakTotal += totalChecks;
        peakBroken += brokenCount;
      } else {
        offPeakTotal += totalChecks;
        offPeakBroken += brokenCount;
      }
    });
    const durationMetrics = finalizeDurationMetrics(accumulator);

    return {
      peakBroken,
      peakTotal,
      peakRate: peakTotal > 0 ? (peakBroken / peakTotal) * 100 : 0,
      offPeakBroken,
      offPeakTotal,
      offPeakRate: offPeakTotal > 0 ? (offPeakBroken / offPeakTotal) * 100 : 0,
      peakAbnormalDurationHours: durationMetrics.peakAbnormalDurationHours || 0,
      peakDurationHours: durationMetrics.peakDurationHours || 0,
      peakDurationRate: durationMetrics.ratioHigh || 0,
      offPeakAbnormalDurationHours:
        durationMetrics.lowAbnormalDurationHours || 0,
      offPeakDurationHours: durationMetrics.lowDurationHours || 0,
      offPeakDurationRate: durationMetrics.ratioLow || 0,
    };
  }

  // 按变体组分组统计
  static async getStatisticsByVariantGroup(params = {}) {
    const { country = '', startTime = '', endTime = '', limit = 10 } = params;

    let sql = `
      SELECT
        mh.variant_group_id,
        vg.name as variant_group_name,
        COUNT(*) as total_checks,
        SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
        SUM(CASE WHEN mh.is_broken = 0 THEN 1 ELSE 0 END) as normal_count
      FROM monitor_history mh
      LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
      WHERE mh.variant_group_id IS NOT NULL
    `;
    const conditions = [];

    if (country) {
      if (country === 'EU') {
        // EU汇总：包含所有欧洲国家
        sql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        sql += ` AND mh.country = ?`;
        conditions.push(country);
      }
    }

    if (startTime) {
      sql += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    sql += ` GROUP BY mh.variant_group_id, vg.name ORDER BY broken_count DESC, total_checks DESC LIMIT ${Number(
      limit,
    )}`;

    const list = await query(sql, conditions);
    return list;
  }

  // 快速判断某时间范围是否存在原始监控数据（聚合表为空时用于回退）
  static async hasHistoryInRange(startTime = '', endTime = '') {
    let sql = 'SELECT 1 FROM monitor_history WHERE 1=1';
    const conditions = [];

    if (startTime) {
      sql += ' AND check_time >= ?';
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ' AND check_time <= ?';
      conditions.push(endTime);
    }

    sql += ' LIMIT 1';
    const result = await query(sql, conditions);
    return Array.isArray(result) && result.length > 0;
  }

  static canUseAggForRange(timeSlotGranularity, startTime, endTime = '') {
    if (process.env.ANALYTICS_AGG_ENFORCE_LOOKBACK !== '1') {
      return true;
    }

    const baseTime = startTime || endTime;
    if (!baseTime) {
      return false;
    }
    const parsed = new Date(String(baseTime).replace(' ', 'T'));
    if (!Number.isFinite(parsed.getTime())) {
      return false;
    }

    const now = new Date();
    const diffMs = now.getTime() - parsed.getTime();
    const backfillHours =
      Number(process.env.ANALYTICS_AGG_BACKFILL_HOURS) || 48;
    const backfillDays = Number(process.env.ANALYTICS_AGG_BACKFILL_DAYS) || 30;
    const backfillMonths =
      Number(process.env.ANALYTICS_AGG_BACKFILL_MONTHS) || 24;
    const limitMs =
      timeSlotGranularity === 'hour'
        ? backfillHours * 60 * 60 * 1000
        : timeSlotGranularity === 'month'
        ? backfillMonths * 30 * 24 * 60 * 60 * 1000
        : backfillDays * 24 * 60 * 60 * 1000;

    return diffMs <= limitMs;
  }

  // 从聚合表读取预聚合数据（用于加速统计查询）
  static async getAggGroupedRecords(params = {}) {
    const {
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      countries = [],
    } = params;

    const slotSelectFormat =
      timeSlotGranularity === 'hour' ? '%Y-%m-%d %H:00:00' : '%Y-%m-%d';
    const slotWhereFormat =
      timeSlotGranularity === 'hour'
        ? '%Y-%m-%d %H:00:00'
        : '%Y-%m-%d 00:00:00';

    let whereClause = 'WHERE granularity = ?';
    const conditions = [timeSlotGranularity];

    if (startTime) {
      whereClause += ` AND time_slot >= DATE_FORMAT(?, '${slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND time_slot <= DATE_FORMAT(?, '${slotWhereFormat}')`;
      conditions.push(endTime);
    }

    if (Array.isArray(countries) && countries.length > 0) {
      const placeholders = countries.map(() => '?').join(',');
      whereClause += ` AND country IN (${placeholders})`;
      conditions.push(...countries);
    }

    const sql = `
      SELECT
        DATE_FORMAT(time_slot, '${slotSelectFormat}') as time_slot,
        country,
        asin_key,
        check_count,
        broken_count,
        has_broken,
        has_peak,
        first_check_time
      FROM monitor_history_agg
      ${whereClause}
      ORDER BY first_check_time ASC
    `;

    return await query(sql, conditions);
  }

  static async getAggRangeCoverage(tableName, granularity) {
    const allowedTables = new Set([
      'monitor_history_agg',
      'monitor_history_agg_dim',
      'monitor_history_agg_variant_group',
    ]);
    if (!allowedTables.has(tableName)) {
      throw new Error(`不支持的聚合表: ${tableName}`);
    }

    const cacheTtlMs =
      Number(process.env.ANALYTICS_AGG_COVERAGE_CACHE_TTL_MS) || 60000;
    const cacheKey = `${tableName}:${granularity}`;
    const now = Date.now();
    const cached = AGG_COVERAGE_CACHE.get(cacheKey);
    if (cached && now - cached.cachedAt < cacheTtlMs) {
      return cached;
    }

    const minRows = await query(
      `
        SELECT DATE_FORMAT(time_slot, '%Y-%m-%d %H:%i:%s') as slot
        FROM ${tableName}
        WHERE granularity = ?
        ORDER BY time_slot ASC
        LIMIT 1
      `,
      [granularity],
    );
    const maxRows = await query(
      `
        SELECT DATE_FORMAT(time_slot, '%Y-%m-%d %H:%i:%s') as slot
        FROM ${tableName}
        WHERE granularity = ?
        ORDER BY time_slot DESC
        LIMIT 1
      `,
      [granularity],
    );
    const coverage = {
      minSlot: minRows?.[0]?.slot || '',
      maxSlot: maxRows?.[0]?.slot || '',
      cachedAt: now,
    };
    AGG_COVERAGE_CACHE.set(cacheKey, coverage);
    return coverage;
  }

  static async hasMissingAggSlotsInRange(
    tableName,
    granularity,
    startTime = '',
    endTime = '',
    options = {},
  ) {
    const allowedTables = new Set([
      'monitor_history_agg',
      'monitor_history_agg_dim',
      'monitor_history_agg_variant_group',
    ]);
    if (!allowedTables.has(tableName)) {
      throw new Error(`不支持的聚合表: ${tableName}`);
    }

    const alignedStart =
      options.alignedStart || alignTimeToSlotText(startTime, granularity);
    const alignedEnd =
      options.alignedEnd || alignTimeToSlotText(endTime, granularity);
    if (!alignedStart || !alignedEnd || alignedEnd < alignedStart) {
      return false;
    }

    const expectedSlotCount = getExpectedSlotCount(
      alignedStart,
      alignedEnd,
      granularity,
    );
    if (expectedSlotCount <= 0) {
      return false;
    }
    const maxCoverageSlots =
      Number(process.env.ANALYTICS_AGG_SLOT_COVERAGE_MAX_SLOTS) || 5000;
    if (expectedSlotCount > maxCoverageSlots) {
      logger.warn('[统计查询] 聚合表时间槽覆盖检查范围过大，回退备用数据源', {
        tableName,
        granularity,
        expectedSlotCount,
        maxCoverageSlots,
        startTime,
        endTime,
      });
      return true;
    }

    const cacheTtlMs =
      Number(process.env.ANALYTICS_AGG_COVERAGE_CACHE_TTL_MS) || 60000;
    const country = String(options.country || '')
      .trim()
      .toUpperCase();
    const rawExtraWhere = String(options.rawExtraWhere || '').trim();
    const cacheKey = [
      'slotCoverage',
      tableName,
      granularity,
      alignedStart,
      alignedEnd,
      startTime || '',
      endTime || '',
      country,
      rawExtraWhere,
    ].join(':');
    const now = Date.now();
    const cached = AGG_COVERAGE_CACHE.get(cacheKey);
    if (cached && now - cached.cachedAt < cacheTtlMs) {
      return Boolean(cached.hasMissing);
    }

    let countryClause = '';
    const countryConditions = [];
    if (country) {
      if (country === 'EU') {
        countryClause = ` AND country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        countryClause = ' AND country = ?';
        countryConditions.push(country);
      }
    }

    const expectedSlots = buildSlotTexts(alignedStart, alignedEnd, granularity);
    const rows = await query(
      `
        SELECT DATE_FORMAT(time_slot, '%Y-%m-%d %H:%i:%s') as time_slot
        FROM ${tableName}
        WHERE granularity = ?
          AND time_slot >= CAST(? AS DATETIME)
          AND time_slot <= CAST(? AS DATETIME)
          ${countryClause}
        GROUP BY time_slot
        ORDER BY time_slot ASC
      `,
      [granularity, alignedStart, alignedEnd, ...countryConditions],
    );
    const coveredSlots = new Set(
      rows.map((row) => row?.time_slot).filter(Boolean),
    );
    const coveredSlotCount = coveredSlots.size;
    const missingSlots = expectedSlots.filter(
      (slot) => !coveredSlots.has(slot),
    );
    let firstMissingSlot = '';
    for (const slot of missingSlots) {
      const hasRawHistory = await MonitorHistory.hasRawHistoryForAggSlot(
        granularity,
        slot,
        {
          country,
          rawExtraWhere,
          startTime,
          endTime,
        },
      );
      if (hasRawHistory) {
        firstMissingSlot = slot;
        break;
      }
    }
    const missingSlotCount = Math.max(0, expectedSlotCount - coveredSlotCount);
    const hasMissing = Boolean(firstMissingSlot);

    AGG_COVERAGE_CACHE.set(cacheKey, {
      hasMissing,
      coveredSlotCount,
      expectedSlotCount,
      firstMissingSlot,
      cachedAt: now,
    });

    if (hasMissing) {
      logger.info('[统计查询] 聚合表时间槽覆盖不足，回退备用数据源', {
        tableName,
        granularity,
        coveredSlotCount,
        expectedSlotCount,
        missingSlotCount,
        firstMissingSlot,
        startTime,
        endTime,
      });
    }

    return hasMissing;
  }

  static async hasRawHistoryForAggSlot(granularity, slot, options = {}) {
    const slotColumn = getRawSlotColumnForGranularity(granularity);
    const country = String(options.country || '')
      .trim()
      .toUpperCase();
    const rawExtraWhere = String(options.rawExtraWhere || '').trim();
    let whereClause = `
      WHERE mh.${slotColumn} = CAST(? AS DATETIME)
        AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
          'mh.check_type',
          'mh.asin_id',
          'mh.asin_code',
        )}
    `;
    const conditions = [slot];

    if (options.startTime) {
      whereClause += ' AND mh.check_time >= ?';
      conditions.push(options.startTime);
    }

    if (options.endTime) {
      whereClause += ' AND mh.check_time <= ?';
      conditions.push(options.endTime);
    }

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND mh.country = ?';
        conditions.push(country);
      }
    }

    if (rawExtraWhere) {
      whereClause += ` AND ${rawExtraWhere}`;
    }

    const rows = await query(
      `
        SELECT 1
        FROM monitor_history mh
        ${whereClause}
        LIMIT 1
      `,
      conditions,
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  static async isAggTableCoveringRange(
    tableName,
    granularity,
    startTime = '',
    endTime = '',
    options = {},
  ) {
    const coverage = await MonitorHistory.getAggRangeCoverage(
      tableName,
      granularity,
    );
    if (!coverage.minSlot || !coverage.maxSlot) {
      return false;
    }

    const alignedStart = alignTimeToSlotText(startTime, granularity);
    const alignedEnd = alignTimeToSlotText(endTime, granularity);
    let alignedEndForCheck = alignedEnd;
    if (alignedEnd) {
      // 当查询endTime落在未来（例如当天23:59:59）时，按当前时间槽做覆盖判断，避免误判回退
      const nowAligned = alignTimeToSlotText(
        formatDateToSqlText(new Date()),
        granularity,
      );
      if (nowAligned && alignedEndForCheck > nowAligned) {
        alignedEndForCheck = nowAligned;
      }
    }

    if (alignedStart && coverage.minSlot > alignedStart) {
      return false;
    }
    if (alignedStart && coverage.maxSlot < alignedStart) {
      return false;
    }

    let completenessEnd = alignedEndForCheck;
    if (alignedEndForCheck && coverage.maxSlot < alignedEndForCheck) {
      // 允许聚合刷新存在小幅滞后，避免因为最后1~2小时未刷新而整体回退原始表
      const lagToleranceMs =
        (Number(process.env.ANALYTICS_AGG_ACCEPTABLE_LAG_MINUTES) || 120) *
        60 *
        1000;
      const maxSlotTime = new Date(
        coverage.maxSlot.replace(' ', 'T'),
      ).getTime();
      const endSlotTime = new Date(
        alignedEndForCheck.replace(' ', 'T'),
      ).getTime();
      if (
        !Number.isFinite(maxSlotTime) ||
        !Number.isFinite(endSlotTime) ||
        endSlotTime - maxSlotTime > lagToleranceMs
      ) {
        return false;
      }
      completenessEnd = coverage.maxSlot;
    }

    const hasMissingSlots = await MonitorHistory.hasMissingAggSlotsInRange(
      tableName,
      granularity,
      startTime,
      endTime,
      {
        ...options,
        alignedStart,
        alignedEnd: completenessEnd,
      },
    );
    if (hasMissingSlots) {
      return false;
    }
    return true;
  }

  static async hasVariantGroupHistoryInRange(params = {}) {
    const { startTime = '', endTime = '', country = '' } = params;
    let sql = `
      SELECT 1
      FROM monitor_history mh
      WHERE mh.variant_group_id IS NOT NULL
        AND (mh.asin_id IS NOT NULL OR NULLIF(mh.asin_code, '') IS NOT NULL)
        AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
          'mh.check_type',
          'mh.asin_id',
          'mh.asin_code',
        )}
    `;
    const conditions = [];

    if (startTime) {
      sql += ' AND mh.check_time >= ?';
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ' AND mh.check_time < ?';
      conditions.push(endTime);
    }

    if (country) {
      if (country === 'EU') {
        sql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        sql += ' AND mh.country = ?';
        conditions.push(country);
      }
    }

    sql += ' LIMIT 1';
    const rows = await query(sql, conditions);
    return Array.isArray(rows) && rows.length > 0;
  }

  static async isVariantGroupAggTableCoveringRange(
    granularity,
    startTime = '',
    endTime = '',
    country = '',
  ) {
    const coverage = await MonitorHistory.getAggRangeCoverage(
      'monitor_history_agg_variant_group',
      granularity,
    );
    if (!coverage.minSlot || !coverage.maxSlot) {
      return false;
    }

    const alignedStart = alignTimeToSlotText(startTime, granularity);
    const alignedEnd = alignTimeToSlotText(endTime, granularity);
    let alignedEndForCheck = alignedEnd;
    if (alignedEnd) {
      const nowAligned = alignTimeToSlotText(
        formatDateToSqlText(new Date()),
        granularity,
      );
      if (nowAligned && alignedEndForCheck > nowAligned) {
        alignedEndForCheck = nowAligned;
      }
    }

    if (alignedStart && coverage.maxSlot < alignedStart) {
      return false;
    }

    let completenessEnd = alignedEndForCheck;
    if (alignedEndForCheck && coverage.maxSlot < alignedEndForCheck) {
      const lagToleranceMs =
        (Number(process.env.ANALYTICS_AGG_ACCEPTABLE_LAG_MINUTES) || 120) *
        60 *
        1000;
      const maxSlotTime = new Date(
        coverage.maxSlot.replace(' ', 'T'),
      ).getTime();
      const endSlotTime = new Date(
        alignedEndForCheck.replace(' ', 'T'),
      ).getTime();
      if (
        !Number.isFinite(maxSlotTime) ||
        !Number.isFinite(endSlotTime) ||
        endSlotTime - maxSlotTime > lagToleranceMs
      ) {
        return false;
      }
      completenessEnd = coverage.maxSlot;
    }

    if (alignedStart && coverage.minSlot > alignedStart) {
      const hasMissingRawHistory =
        await MonitorHistory.hasVariantGroupHistoryInRange({
          startTime,
          endTime: coverage.minSlot,
          country,
        });
      if (hasMissingRawHistory) {
        return false;
      }
    }

    const hasMissingSlots = await MonitorHistory.hasMissingAggSlotsInRange(
      'monitor_history_agg_variant_group',
      granularity,
      startTime,
      endTime,
      {
        alignedStart,
        alignedEnd: completenessEnd,
        country,
        rawExtraWhere: 'mh.variant_group_id IS NOT NULL',
      },
    );
    if (hasMissingSlots) {
      return false;
    }

    return true;
  }

  static buildSummaryMetrics(row = {}) {
    const totalChecks = Number(row.total_checks) || 0;
    const brokenCount = Number(row.broken_count) || 0;
    const peakBroken = Number(row.peak_broken) || 0;
    const peakTotal = Number(row.peak_total) || 0;
    const lowBroken = Number(row.low_broken) || 0;
    const lowTotal = Number(row.low_total) || 0;
    const totalAsinsDedup = Number(row.total_asins_dedup) || 0;
    const brokenAsinsDedup = Number(row.broken_asins_dedup) || 0;

    const ratioAllAsin =
      totalChecks > 0 ? (brokenCount / totalChecks) * 100 : 0;
    const ratioAllTime =
      totalAsinsDedup > 0 ? (brokenAsinsDedup / totalAsinsDedup) * 100 : 0;
    const globalPeakRate =
      totalChecks > 0 ? (peakBroken / totalChecks) * 100 : 0;
    const globalLowRate = totalChecks > 0 ? (lowBroken / totalChecks) * 100 : 0;
    const ratioHigh = peakTotal > 0 ? (peakBroken / peakTotal) * 100 : 0;
    const ratioLow = lowTotal > 0 ? (lowBroken / lowTotal) * 100 : 0;

    return {
      totalChecks,
      ratioAllAsin,
      ratioAllTime,
      globalPeakRate,
      globalLowRate,
      ratioHigh,
      ratioLow,
      brokenCount,
      totalAsinsDedup,
      brokenAsinsDedup,
      peakBroken,
      peakTotal,
      lowBroken,
      lowTotal,
    };
  }

  static buildPeriodSummaryGroupWhereClause(
    groupList = [],
    {
      alias = 'agg',
      siteField = 'site',
      brandField = 'brand',
      countryField = 'country',
    } = {},
  ) {
    if (!Array.isArray(groupList) || groupList.length === 0) {
      return {
        clause: '',
        conditions: [],
      };
    }

    const clause = groupList
      .map(
        () =>
          `(${alias}.${countryField} = ? AND COALESCE(${alias}.${siteField}, '') = ? AND COALESCE(${alias}.${brandField}, '') = ?)`,
      )
      .join(' OR ');
    const conditions = groupList.flatMap((item) => [
      item.country || '',
      item.site || '',
      item.brand || '',
    ]);

    return {
      clause: ` AND (${clause})`,
      conditions,
    };
  }

  static async getPeriodSummaryPageGroupsFromAgg(params = {}) {
    const {
      country = '',
      site = '',
      brand = '',
      startTime = '',
      endTime = '',
      sourceGranularity = 'day',
      current = 1,
      pageSize = 10,
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const aggTable = 'monitor_history_agg_dim';
    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      aggTable,
      sourceGranularity,
      startTime,
      endTime,
      { country },
    );
    if (!isCovered) {
      throw new Error(`聚合表覆盖不足，回退原始表: ${aggTable}`);
    }

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [sourceGranularity];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND agg.country = ?';
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    if (site) {
      whereClause += ' AND agg.site = ?';
      conditions.push(site);
    }

    if (brand) {
      whereClause += ' AND agg.brand = ?';
      conditions.push(brand);
    }

    const safeCurrent = Math.max(1, Number(current) || 1);
    const safePageSize = Math.max(1, Number(pageSize) || 10);
    const offset = (safeCurrent - 1) * safePageSize;

    const groupedSql = `
      SELECT
        agg.country,
        agg.site,
        agg.brand
      FROM ${aggTable} agg
      ${whereClause}
      GROUP BY agg.country, agg.site, agg.brand
    `;

    const rows = await query(
      `SELECT grouped.*, COUNT(1) OVER() as total_rows
       FROM (${groupedSql}) grouped
       ORDER BY grouped.country ASC, grouped.site ASC, grouped.brand ASC
       LIMIT ${safePageSize} OFFSET ${offset}`,
      conditions,
    );

    let total = Number(rows?.[0]?.total_rows || 0);
    if (rows.length === 0 && offset > 0) {
      const countRows = await query(
        `SELECT COUNT(1) as total
         FROM (${groupedSql}) grouped`,
        conditions,
      );
      total = Number(countRows?.[0]?.total || 0);
    }

    if (total === 0) {
      const hasRaw = await MonitorHistory.hasHistoryInRange(startTime, endTime);
      if (hasRaw) {
        throw new Error('聚合结果为空，触发回退');
      }
    }

    return {
      total,
      current: safeCurrent,
      pageSize: safePageSize,
      list: rows.map((item) => ({
        country: item.country || '',
        site: item.site || '',
        brand: item.brand || '',
      })),
    };
  }

  static async getPeriodSummaryPageGroupsFromRaw(params = {}) {
    const {
      country = '',
      site = '',
      brand = '',
      startTime = '',
      endTime = '',
      current = 1,
      pageSize = 10,
    } = params;

    let whereClause = `WHERE ${MonitorHistory.getAnalyticsAsinHistoryFilter(
      'mh.check_type',
      'mh.asin_id',
      'mh.asin_code',
    )}`;
    const conditions = [];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND mh.country = ?';
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ' AND mh.check_time >= ?';
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ' AND mh.check_time <= ?';
      conditions.push(endTime);
    }

    if (site) {
      whereClause += " AND COALESCE(mh.site_snapshot, '') = ?";
      conditions.push(site);
    }

    if (brand) {
      whereClause += " AND COALESCE(mh.brand_snapshot, '') = ?";
      conditions.push(brand);
    }

    const safeCurrent = Math.max(1, Number(current) || 1);
    const safePageSize = Math.max(1, Number(pageSize) || 10);
    const offset = (safeCurrent - 1) * safePageSize;
    const groupedSql = `
      SELECT
        mh.country,
        COALESCE(mh.site_snapshot, '') as site,
        COALESCE(mh.brand_snapshot, '') as brand
      FROM monitor_history mh
      ${whereClause}
      GROUP BY mh.country, COALESCE(mh.site_snapshot, ''), COALESCE(mh.brand_snapshot, '')
    `;
    const rows = await query(
      `SELECT grouped.*, COUNT(1) OVER() as total_rows
       FROM (${groupedSql}) grouped
       ORDER BY grouped.country ASC, grouped.site ASC, grouped.brand ASC
       LIMIT ${safePageSize} OFFSET ${offset}`,
      conditions,
    );

    let total = Number(rows?.[0]?.total_rows || 0);
    if (rows.length === 0 && offset > 0) {
      const countRows = await query(
        `SELECT COUNT(1) as total
         FROM (${groupedSql}) grouped`,
        conditions,
      );
      total = Number(countRows?.[0]?.total || 0);
    }

    return {
      total,
      current: safeCurrent,
      pageSize: safePageSize,
      list: rows.map((item) => ({
        country: item.country || '',
        site: item.site || '',
        brand: item.brand || '',
      })),
    };
  }

  static async getDurationSourceRowsFromAggForGroups(params = {}) {
    const {
      startTime = '',
      endTime = '',
      sourceGranularity = 'day',
      groupList = [],
    } = params;

    if (!Array.isArray(groupList) || groupList.length === 0) {
      return [];
    }

    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const aggTable = 'monitor_history_agg_dim';
    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      aggTable,
      sourceGranularity,
      startTime,
      endTime,
    );
    if (!isCovered) {
      throw new Error(`聚合表覆盖不足，回退原始表: ${aggTable}`);
    }

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [sourceGranularity];

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    const groupClause = MonitorHistory.buildPeriodSummaryGroupWhereClause(
      groupList,
      {
        alias: 'agg',
      },
    );
    whereClause += groupClause.clause;
    conditions.push(...groupClause.conditions);

    return await query(
      `
        SELECT
          DATE_FORMAT(agg.time_slot, '${config.aggSlotFormat}') as slot_period,
          agg.country,
          agg.site,
          agg.brand,
          agg.asin_key,
          agg.check_count as total_checks,
          agg.broken_count,
          agg.has_peak
        FROM ${aggTable} agg
        ${whereClause}
        ORDER BY agg.time_slot ASC, agg.country ASC, agg.site ASC, agg.brand ASC, agg.asin_key ASC
      `,
      conditions,
    );
  }

  static async getDurationSourceRowsFromRawForGroups(params = {}) {
    const {
      startTime = '',
      endTime = '',
      sourceGranularity = 'day',
      groupList = [],
    } = params;

    if (!Array.isArray(groupList) || groupList.length === 0) {
      return [];
    }

    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const isPeakCase = MonitorHistory.getPeakHourCase(
      'mh.country',
      'mh.check_time',
    );
    let whereClause = `WHERE ${MonitorHistory.getAnalyticsAsinHistoryFilter(
      'mh.check_type',
      'mh.asin_id',
      'mh.asin_code',
    )}`;
    const conditions = [];

    if (startTime) {
      whereClause += ' AND mh.check_time >= ?';
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ' AND mh.check_time <= ?';
      conditions.push(endTime);
    }

    const groupClause = MonitorHistory.buildPeriodSummaryGroupWhereClause(
      groupList,
      {
        alias: 'mh',
        siteField: 'site_snapshot',
        brandField: 'brand_snapshot',
      },
    );
    whereClause += groupClause.clause;
    conditions.push(...groupClause.conditions);

    return await query(
      `
        SELECT
          DATE_FORMAT(${config.rawSlotExpr}, '${config.rawSlotFormat}') as slot_period,
          mh.country,
          COALESCE(mh.site_snapshot, '') as site,
          COALESCE(mh.brand_snapshot, '') as brand,
          COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id)) as asin_key,
          COUNT(*) as total_checks,
          SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
          MAX(${isPeakCase}) as has_peak
        FROM monitor_history mh
        ${whereClause}
        AND (mh.asin_id IS NOT NULL OR NULLIF(mh.asin_code, '') IS NOT NULL)
        GROUP BY
          ${config.rawSlotExpr},
          mh.country,
          COALESCE(mh.site_snapshot, ''),
          COALESCE(mh.brand_snapshot, ''),
          COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id))
        ORDER BY ${config.rawSlotExpr} ASC, mh.country ASC, COALESCE(mh.site_snapshot, '') ASC, COALESCE(mh.brand_snapshot, '') ASC
      `,
      conditions,
    );
  }

  static async getStatusIntervalCoverage() {
    const [rangeRow = {}] = await query(
      `SELECT
         DATE_FORMAT(MIN(interval_start), '%Y-%m-%d %H:%i:%s') as min_start
       FROM monitor_history_status_interval`,
    );
    const [watermarkRow = {}] = await query(
      `SELECT
         DATE_FORMAT(last_check_time, '%Y-%m-%d %H:%i:%s') as last_check_time
       FROM analytics_refresh_watermark
       WHERE processor_name = 'monitor_history_status_interval'`,
    );
    return {
      minStart: rangeRow?.min_start || '',
      lastCheckTime: watermarkRow?.last_check_time || '',
    };
  }

  static async canUseStatusIntervalForRange(startTime = '', endTime = '') {
    const coverage = await MonitorHistory.getStatusIntervalCoverage();
    if (!coverage.minStart || !coverage.lastCheckTime) {
      return false;
    }

    const normalizedStart = startTime ? String(startTime).trim() : '';
    const normalizedEnd = endTime ? String(endTime).trim() : '';
    if (normalizedStart && coverage.minStart > normalizedStart) {
      return false;
    }

    if (normalizedEnd) {
      const maxCoveredTime = parseDateTimeInput(coverage.lastCheckTime);
      const requestedEnd = parseDateTimeInput(normalizedEnd);
      const lagToleranceMs =
        (Number(process.env.ANALYTICS_AGG_ACCEPTABLE_LAG_MINUTES) || 120) *
        60 *
        1000;
      if (
        !maxCoveredTime ||
        !requestedEnd ||
        requestedEnd.getTime() - maxCoveredTime.getTime() > lagToleranceMs
      ) {
        return false;
      }
    }

    return true;
  }

  static async getAbnormalDurationIntervalRows(params = {}) {
    const {
      asinIds = [],
      asinCodes = [],
      variantGroupId = '',
      country = '',
      startTime = '',
      endTime = '',
      asinType = '',
      asinName = '',
      variantGroupName = '',
    } = params;
    const normalizedAsinIds = Array.isArray(asinIds) ? asinIds : [];
    const normalizedAsinCodes = Array.isArray(asinCodes) ? asinCodes : [];
    const normalizedAsinType = asinType ? String(asinType).trim() : '';
    const effectiveEndTime = endTime || formatDateToSqlText(new Date());
    const effectiveStartTime = startTime || '1970-01-01 00:00:00';

    let whereClause =
      'WHERE si.interval_start < ? AND COALESCE(si.interval_end, ?) > ?';
    const conditions = [effectiveEndTime, effectiveEndTime, effectiveStartTime];

    if (variantGroupId) {
      whereClause += ' AND si.variant_group_id = ?';
      conditions.push(variantGroupId);
    }

    if (normalizedAsinIds.length > 0) {
      const placeholders = normalizedAsinIds.map(() => '?').join(',');
      whereClause += ` AND si.asin_id IN (${placeholders})`;
      conditions.push(...normalizedAsinIds);
    }

    if (normalizedAsinCodes.length > 0) {
      const placeholders = normalizedAsinCodes.map(() => '?').join(',');
      whereClause += ` AND COALESCE(NULLIF(si.asin_code, ''), a.asin) IN (${placeholders})`;
      conditions.push(...normalizedAsinCodes);
    }

    if (variantGroupName) {
      whereClause += ` AND COALESCE(NULLIF(si.variant_group_name, ''), vg.name, '') LIKE ?`;
      conditions.push(`%${variantGroupName}%`);
    }

    if (asinName) {
      whereClause += ` AND COALESCE(NULLIF(si.asin_name, ''), a.name, '') LIKE ?`;
      conditions.push(`%${asinName}%`);
    }

    if (normalizedAsinType) {
      if (normalizedAsinType === '1' || normalizedAsinType === 'MAIN_LINK') {
        whereClause += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
      } else if (
        normalizedAsinType === '2' ||
        normalizedAsinType === 'SUB_REVIEW'
      ) {
        whereClause += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
      } else {
        whereClause += ' AND a.asin_type = ?';
        conditions.push(normalizedAsinType);
      }
    }

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND si.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND si.country = ?';
        conditions.push(country);
      }
    }

    return await query(
      `
        SELECT
          si.asin_key,
          si.asin_id,
          COALESCE(NULLIF(si.asin_code, ''), a.asin) as asin,
          COALESCE(NULLIF(si.asin_name, ''), a.name, COALESCE(NULLIF(si.asin_code, ''), CONCAT('ID#', si.asin_id))) as asin_name,
          si.country,
          si.variant_group_id,
          COALESCE(NULLIF(si.variant_group_name, ''), vg.name, '') as variant_group_name,
          DATE_FORMAT(si.interval_start, '%Y-%m-%d %H:%i:%s') as interval_start,
          DATE_FORMAT(si.interval_end, '%Y-%m-%d %H:%i:%s') as interval_end,
          si.is_broken
        FROM monitor_history_status_interval si
        LEFT JOIN asins a ON a.id = si.asin_id
        LEFT JOIN variant_groups vg ON vg.id = si.variant_group_id
        ${whereClause}
        ORDER BY si.country ASC, si.asin_key ASC, si.interval_start ASC
      `,
      conditions,
    );
  }

  static getPeakHourCase(countryField, timeField = 'mh.check_time') {
    const hourExpr = `HOUR(DATE_ADD(${timeField}, INTERVAL 8 HOUR))`;
    return `CASE
      WHEN ${countryField} = 'US' THEN
        (${hourExpr} >= 2 AND ${hourExpr} < 6)
        OR (${hourExpr} >= 9 AND ${hourExpr} < 12)
      WHEN ${countryField} = 'UK' THEN
        ${hourExpr} >= 22
        OR (${hourExpr} >= 0 AND ${hourExpr} < 2)
        OR (${hourExpr} >= 3 AND ${hourExpr} < 6)
      WHEN ${countryField} IN ('DE', 'FR', 'ES', 'IT') THEN
        ${hourExpr} >= 20
        OR (${hourExpr} >= 2 AND ${hourExpr} < 5)
      ELSE 0
    END`;
  }

  static async getAllCountriesSummaryFromAgg(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      sourceGranularity = timeSlotGranularity,
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);

    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      'monitor_history_agg',
      sourceGranularity,
      startTime,
      endTime,
      { country },
    );
    if (!isCovered) {
      throw new Error('聚合表覆盖不足，回退原始表: monitor_history_agg');
    }

    let whereClause = 'WHERE granularity = ?';
    const conditions = [
      startTime || '1000-01-01 00:00:00',
      endTime || '9999-12-31 23:59:59',
      sourceGranularity,
    ];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND agg.country = ?';
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    const bucketHoursExpr = getAggBucketHoursSqlExpr(sourceGranularity, 'agg');
    const baseSql = `
      SELECT
        'ALL' as group_key,
        'ALL' as group_label,
        agg.asin_key,
        agg.check_count,
        agg.broken_count,
        agg.has_peak,
        ${bucketHoursExpr} as bucket_hours
      FROM monitor_history_agg agg
      ${whereClause}
    `;

    const sql = `
      ${getAggDurationCtesSql(baseSql)}
      SELECT
        ${getDurationMetricsSqlSelect('asin_metrics')}
      FROM asin_metrics
      GROUP BY asin_metrics.group_key
    `;

    const [row] = await query(sql, conditions);
    return normalizeSqlDurationMetricRow(row || {});
  }

  static async getAllCountriesSummaryFromRaw(params = {}) {
    const {
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
    } = params;

    const slotExpr =
      timeSlotGranularity === 'hour' ? 'mh.hour_ts' : 'mh.day_ts';
    const isPeakCase = MonitorHistory.getPeakHourCase(
      'mh.country',
      'mh.check_time',
    );

    let whereClause = 'WHERE 1=1';
    const conditions = [];

    if (startTime) {
      whereClause += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    whereClause += ` AND ${MonitorHistory.getAnalyticsAsinHistoryFilter(
      'mh.check_type',
      'mh.asin_id',
      'mh.asin_code',
    )}`;

    const sql = `
      SELECT
        SUM(sub.check_count) as total_checks,
        SUM(sub.broken_count) as broken_count,
        SUM(CASE WHEN sub.has_peak = 1 THEN sub.check_count ELSE 0 END) as peak_total,
        SUM(CASE WHEN sub.has_peak = 1 THEN sub.broken_count ELSE 0 END) as peak_broken,
        SUM(CASE WHEN sub.has_peak = 0 THEN sub.check_count ELSE 0 END) as low_total,
        SUM(CASE WHEN sub.has_peak = 0 THEN sub.broken_count ELSE 0 END) as low_broken,
        COUNT(*) as total_asins_dedup,
        SUM(CASE WHEN sub.has_broken = 1 THEN 1 ELSE 0 END) as broken_asins_dedup
      FROM (
        SELECT
          ${slotExpr} as slot_raw,
          mh.country,
          COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id)) as asin_key,
          COUNT(*) as check_count,
          SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count,
          MAX(mh.is_broken) as has_broken,
          MAX(${isPeakCase}) as has_peak
        FROM monitor_history mh
        ${whereClause}
        AND (mh.asin_id IS NOT NULL OR NULLIF(mh.asin_code, '') IS NOT NULL)
        GROUP BY ${slotExpr}, mh.country, COALESCE(NULLIF(mh.asin_code, ''), CONCAT('ID#', mh.asin_id))
      ) sub
    `;

    const [row] = await query(sql, conditions);
    return row || {};
  }

  // 全部国家汇总统计
  static async getAllCountriesSummary(params = {}) {
    const {
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      includeMeta = false,
    } = params;

    // 生成缓存键
    const cacheKey = `allCountriesSummary:${ANALYTICS_CACHE_VERSION}:${startTime}:${endTime}:${timeSlotGranularity}`;
    const latestCacheKey = `allCountriesSummary:${startTime}:${endTime}:${timeSlotGranularity}`;
    const ttlMs =
      Number(process.env.ANALYTICS_ALL_COUNTRIES_SUMMARY_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      return resolveCachedAnalyticsResult(cached, includeMeta);
    }
    const busyFallbackResult = await getBusyFallbackAnalyticsResult(
      latestCacheKey,
      includeMeta,
      getAnalyticsBusyContext(),
    );
    if (busyFallbackResult) {
      logger.warn(
        `[统计查询] getAllCountriesSummary busy fallback hit, granularity=${timeSlotGranularity}`,
      );
      return busyFallbackResult;
    }

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      timeSlotGranularity,
      startTime,
      endTime,
    );
    let result = null;
    let source = 'raw';

    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        result = await MonitorHistory.getAllCountriesSummaryFromAgg({
          startTime,
          endTime,
          timeSlotGranularity,
          sourceGranularity,
        });
        logger.info('[统计查询] getAllCountriesSummary 使用聚合表');
        source = 'agg';
      } catch (error) {
        logger.warn(
          '[统计查询] getAllCountriesSummary 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        result = null;
      }
    }

    if (!result) {
      const sourceRows = await MonitorHistory.getDurationSourceRowsFromRaw({
        startTime,
        endTime,
        sourceGranularity,
      });
      source = 'raw';
      const [metrics = {}] = MonitorHistory.buildDurationRowsByGroup(
        sourceRows,
        {
          sourceGranularity,
          targetGranularity: timeSlotGranularity,
          queryStartDate: parseDateTimeInput(startTime),
          queryEndDate: parseDateTimeInput(endTime),
          buildGroupKey: () => 'ALL',
          buildGroupMeta: () => ({}),
        },
      );
      result = metrics || {};
    }

    result = {
      timeRange: startTime && endTime ? `${startTime} ~ ${endTime}` : '',
      ...normalizeSqlDurationMetricRow(result),
    };

    const generatedAt = formatDateToSqlText(new Date());
    await storeAnalyticsResult(
      cacheKey,
      latestCacheKey,
      result,
      {
        source,
        generatedAt,
      },
      ttlMs,
    );
    return finalizeAnalyticsResult(result, {
      includeMeta,
      source,
      generatedAt,
    });
  }

  // 区域汇总统计（美国/欧洲）
  static async getRegionSummaryFromAgg(params = {}) {
    const {
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      sourceGranularity = timeSlotGranularity,
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      'monitor_history_agg',
      sourceGranularity,
      startTime,
      endTime,
    );
    if (!isCovered) {
      throw new Error('聚合表覆盖不足，回退原始表: monitor_history_agg');
    }

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [
      startTime || '1000-01-01 00:00:00',
      endTime || '9999-12-31 23:59:59',
      sourceGranularity,
    ];

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    const bucketHoursExpr = getAggBucketHoursSqlExpr(sourceGranularity, 'agg');
    const sql = `
      WITH source_base AS (
        SELECT
          agg.country,
          agg.asin_key,
          agg.check_count,
          agg.broken_count,
          agg.has_peak,
          ${bucketHoursExpr} as bucket_hours
        FROM monitor_history_agg agg
        ${whereClause}
      ),
      base AS (
        SELECT
          source_base.country as group_key,
          source_base.country as group_label,
          source_base.asin_key,
          source_base.check_count,
          source_base.broken_count,
          source_base.has_peak,
          source_base.bucket_hours
        FROM source_base
        WHERE source_base.country IN ('US', 'UK', 'DE', 'FR', 'ES', 'IT')
        UNION ALL
        SELECT
          'EU_TOTAL' as group_key,
          'EU_TOTAL' as group_label,
          source_base.asin_key,
          source_base.check_count,
          source_base.broken_count,
          source_base.has_peak,
          source_base.bucket_hours
        FROM source_base
        WHERE source_base.country IN ('UK', 'DE', 'FR', 'ES', 'IT')
      ),
      asin_metrics AS (
        SELECT
          base.group_key,
          base.group_label,
          base.asin_key,
          SUM(base.bucket_hours) as total_duration_hours,
          SUM(base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END) as abnormal_duration_hours,
          SUM(CASE WHEN base.has_peak = 1 THEN base.bucket_hours ELSE 0 END) as peak_duration_hours,
          SUM(CASE WHEN base.has_peak = 1 THEN base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END ELSE 0 END) as peak_abnormal_duration_hours,
          SUM(CASE WHEN base.has_peak = 0 THEN base.bucket_hours ELSE 0 END) as low_duration_hours,
          SUM(CASE WHEN base.has_peak = 0 THEN base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END ELSE 0 END) as low_abnormal_duration_hours,
          SUM(base.check_count) as total_checks,
          SUM(base.broken_count) as broken_count
        FROM base
        WHERE base.bucket_hours > 0
        GROUP BY base.group_key, base.group_label, base.asin_key
      )
      SELECT
        asin_metrics.group_label as regionCode,
        ${getDurationMetricsSqlSelect('asin_metrics')}
      FROM asin_metrics
      GROUP BY asin_metrics.group_key, asin_metrics.group_label
    `;
    const rows = await query(sql, conditions);
    return rows.map((row) =>
      normalizeSqlDurationMetricRow(row, {
        regionCode: row.regionCode || '',
      }),
    );
  }

  static async getRegionSummary(params = {}) {
    const {
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      includeMeta = false,
    } = params;

    // 生成缓存键
    const cacheKey = `regionSummary:${ANALYTICS_CACHE_VERSION}:${startTime}:${endTime}:${timeSlotGranularity}`;
    const latestCacheKey = `regionSummary:${startTime}:${endTime}:${timeSlotGranularity}`;
    const ttlMs = Number(process.env.ANALYTICS_REGION_SUMMARY_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      return resolveCachedAnalyticsResult(cached, includeMeta);
    }
    const busyFallbackResult = await getBusyFallbackAnalyticsResult(
      latestCacheKey,
      includeMeta,
      getAnalyticsBusyContext(),
    );
    if (busyFallbackResult) {
      logger.warn(
        `[统计查询] getRegionSummary busy fallback hit, granularity=${timeSlotGranularity}`,
      );
      return busyFallbackResult;
    }

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      timeSlotGranularity,
      startTime,
      endTime,
    );
    let regionMetricsRows = null;
    let source = 'raw';

    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        regionMetricsRows = await MonitorHistory.getRegionSummaryFromAgg({
          startTime,
          endTime,
          timeSlotGranularity,
          sourceGranularity,
        });
        logger.info('[统计查询] getRegionSummary 使用聚合表');
        source = 'agg';
      } catch (error) {
        logger.warn(
          '[统计查询] getRegionSummary 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        regionMetricsRows = null;
      }
    }

    let sourceRows = null;
    if (!Array.isArray(regionMetricsRows)) {
      sourceRows = await MonitorHistory.getDurationSourceRowsFromRaw({
        startTime,
        endTime,
        sourceGranularity,
      });
      source = 'raw';
    }

    const supportedRegionCountries = ['US', 'UK', 'DE', 'FR', 'ES', 'IT'];
    const euCountryCodes = ['UK', 'DE', 'FR', 'ES', 'IT'];
    const regionLabelMap = {
      US: '美国',
      EU_TOTAL: '欧洲汇总',
      UK: '英国',
      DE: '德国',
      FR: '法国',
      ES: '西班牙',
      IT: '意大利',
    };
    const timeRangeLabel =
      startTime && endTime ? `${startTime} ~ ${endTime}` : '';
    if (!Array.isArray(regionMetricsRows)) {
      const regionRows = sourceRows.filter((row) =>
        supportedRegionCountries.includes(
          String(row.country || '').toUpperCase(),
        ),
      );

      const countryRegionResult = MonitorHistory.buildDurationRowsByGroup(
        regionRows,
        {
          sourceGranularity,
          targetGranularity: timeSlotGranularity,
          queryStartDate: parseDateTimeInput(startTime),
          queryEndDate: parseDateTimeInput(endTime),
          buildGroupKey: (_, row) => {
            const regionCode = String(row.country || '').toUpperCase();
            return supportedRegionCountries.includes(regionCode)
              ? regionCode
              : '';
          },
          buildGroupMeta: (_, row) => {
            const regionCode = String(row.country || '').toUpperCase();
            return {
              region: regionLabelMap[regionCode] || regionCode,
              regionCode,
              timeRange: timeRangeLabel,
            };
          },
        },
      );

      const euSummaryResult = MonitorHistory.buildDurationRowsByGroup(
        regionRows.filter((row) =>
          euCountryCodes.includes(String(row.country || '').toUpperCase()),
        ),
        {
          sourceGranularity,
          targetGranularity: timeSlotGranularity,
          queryStartDate: parseDateTimeInput(startTime),
          queryEndDate: parseDateTimeInput(endTime),
          buildGroupKey: () => 'EU_TOTAL',
          buildGroupMeta: () => ({
            region: regionLabelMap.EU_TOTAL,
            regionCode: 'EU_TOTAL',
            timeRange: timeRangeLabel,
          }),
        },
      );

      regionMetricsRows = [...countryRegionResult, ...euSummaryResult];
    }

    const rowByRegion = new Map(
      regionMetricsRows.map((item) => [item.regionCode, item]),
    );
    const defaultMetrics = {
      totalDurationHours: 0,
      abnormalDurationHours: 0,
      normalDurationHours: 0,
      ratioAllAsin: 0,
      ratioAllTime: 0,
      globalPeakRate: 0,
      globalLowRate: 0,
      ratioHigh: 0,
      ratioLow: 0,
      totalChecks: 0,
      brokenCount: 0,
      totalAsinsDedup: 0,
      brokenAsinsDedup: 0,
      peakDurationHours: 0,
      peakAbnormalDurationHours: 0,
      lowDurationHours: 0,
      lowAbnormalDurationHours: 0,
    };
    const normalizedResult = [
      'US',
      'EU_TOTAL',
      'UK',
      'DE',
      'FR',
      'ES',
      'IT',
    ].map((regionCode) => ({
      region: regionLabelMap[regionCode] || regionCode,
      regionCode,
      timeRange: timeRangeLabel,
      ...defaultMetrics,
      ...(rowByRegion.get(regionCode) || {}),
    }));

    const generatedAt = formatDateToSqlText(new Date());
    await storeAnalyticsResult(
      cacheKey,
      latestCacheKey,
      normalizedResult,
      {
        source,
        generatedAt,
      },
      ttlMs,
    );
    return finalizeAnalyticsResult(normalizedResult, {
      includeMeta,
      source,
      generatedAt,
    });
  }

  // 周期汇总统计（聚合表版本，用于加速大范围查询）
  static async getPeriodSummaryFromAgg(params = {}) {
    const {
      country = '',
      site = '',
      brand = '',
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      current = 1,
      pageSize = 10,
    } = params;

    const slotSelectFormat =
      timeSlotGranularity === 'hour' ? '%Y-%m-%d %H:00:00' : '%Y-%m-%d';
    const slotWhereFormat =
      timeSlotGranularity === 'hour'
        ? '%Y-%m-%d %H:00:00'
        : '%Y-%m-%d 00:00:00';

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [timeSlotGranularity];
    const useDimAgg = Boolean(site || brand);
    const aggTable = useDimAgg
      ? 'monitor_history_agg_dim'
      : 'monitor_history_agg';

    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      aggTable,
      timeSlotGranularity,
      startTime,
      endTime,
      { country },
    );
    if (!isCovered) {
      throw new Error(`聚合表覆盖不足，回退原始表: ${aggTable}`);
    }

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ` AND agg.country = ?`;
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${slotWhereFormat}')`;
      conditions.push(endTime);
    }

    if (useDimAgg && site) {
      whereClause += ` AND agg.site = ?`;
      conditions.push(site);
    }
    if (useDimAgg && brand) {
      whereClause += ` AND agg.brand = ?`;
      conditions.push(brand);
    }

    const selectFields = [
      `DATE_FORMAT(agg.time_slot, '${slotSelectFormat}') as time_slot`,
      'agg.country as country',
      site ? 'agg.site as site' : "'' as site",
      brand ? 'agg.brand as brand' : "'' as brand",
      'SUM(agg.check_count) as total_checks',
      'SUM(agg.broken_count) as broken_count',
      'SUM(CASE WHEN agg.has_peak = 1 THEN agg.check_count ELSE 0 END) as peak_total',
      'SUM(CASE WHEN agg.has_peak = 1 THEN agg.broken_count ELSE 0 END) as peak_broken',
      'SUM(CASE WHEN agg.has_peak = 0 THEN agg.check_count ELSE 0 END) as low_total',
      'SUM(CASE WHEN agg.has_peak = 0 THEN agg.broken_count ELSE 0 END) as low_broken',
      'COUNT(DISTINCT agg.asin_key) as total_asins_dedup',
      'COUNT(DISTINCT CASE WHEN agg.has_broken = 1 THEN agg.asin_key ELSE NULL END) as broken_asins_dedup',
    ];

    const safeCurrent = Math.max(1, Number(current) || 1);
    const safePageSize = Math.max(1, Number(pageSize) || 10);
    const offset = (safeCurrent - 1) * safePageSize;

    const fromClause = `
      FROM ${aggTable} agg
      ${whereClause}
    `;
    const groupByClause = `GROUP BY agg.time_slot, agg.country${
      site ? ', agg.site' : ''
    }${brand ? ', agg.brand' : ''}`;
    const groupedSql = `
      SELECT
        ${selectFields.join(', ')}
      ${fromClause}
      ${groupByClause}
    `;

    const dataSql = `
      SELECT grouped.*, COUNT(1) OVER() as total_rows
      FROM (
        ${groupedSql}
      ) grouped
      ORDER BY grouped.time_slot ASC, grouped.country ASC${
        site ? ', grouped.site ASC' : ''
      }${brand ? ', grouped.brand ASC' : ''}
      LIMIT ${safePageSize} OFFSET ${offset}
    `;

    const queryStartTime = Date.now();
    const groupedRecords = await query(dataSql, conditions);
    let total = Number(groupedRecords?.[0]?.total_rows) || 0;
    if (groupedRecords.length === 0 && offset > 0) {
      const countSql = `
        SELECT COUNT(1) as total
        FROM (
          ${groupedSql}
        ) grouped
      `;
      const countRows = await query(countSql, conditions);
      total = Number(countRows?.[0]?.total) || 0;
    }
    const queryDuration = Date.now() - queryStartTime;
    logger.info(
      `[聚合查询] getPeriodSummaryFromAgg SQL查询完成（${aggTable}），耗时${queryDuration}ms，返回${groupedRecords.length}条记录，总计${total}条`,
    );

    if (total === 0) {
      const hasRaw = await MonitorHistory.hasHistoryInRange(startTime, endTime);
      if (hasRaw) {
        throw new Error('聚合结果为空，触发回退');
      }
    }

    const result = groupedRecords.map((record) => {
      const totalChecks = Number(record.total_checks) || 0;
      const brokenCount = Number(record.broken_count) || 0;
      const peakTotal = Number(record.peak_total) || 0;
      const peakBroken = Number(record.peak_broken) || 0;
      const lowTotal = Number(record.low_total) || 0;
      const lowBroken = Number(record.low_broken) || 0;
      const totalAsinsDedup = Number(record.total_asins_dedup) || 0;
      const brokenAsinsDedup = Number(record.broken_asins_dedup) || 0;

      const ratioAllAsin =
        totalChecks > 0 ? (brokenCount / totalChecks) * 100 : 0;
      const ratioAllTime =
        totalAsinsDedup > 0 ? (brokenAsinsDedup / totalAsinsDedup) * 100 : 0;
      const globalPeakRate =
        totalChecks > 0 ? (peakBroken / totalChecks) * 100 : 0;
      const globalLowRate =
        totalChecks > 0 ? (lowBroken / totalChecks) * 100 : 0;
      const ratioHigh = peakTotal > 0 ? (peakBroken / peakTotal) * 100 : 0;
      const ratioLow = lowTotal > 0 ? (lowBroken / lowTotal) * 100 : 0;

      return {
        timeSlot: record.time_slot,
        country: record.country,
        site: record.site || '',
        brand: record.brand || '',
        totalChecks,
        ratioAllAsin,
        ratioAllTime,
        globalPeakRate,
        globalLowRate,
        ratioHigh,
        ratioLow,
        brokenCount,
        totalAsinsDedup,
        brokenAsinsDedup,
        peakBroken,
        peakTotal,
        lowBroken,
        lowTotal,
      };
    });

    return {
      list: result,
      total,
      current: safeCurrent,
      pageSize: safePageSize,
    };
  }

  // 周期汇总统计（支持国家/站点/品牌筛选和分页）
  static async getPeriodSummary(params = {}) {
    const {
      country = '',
      site = '',
      brand = '',
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      current = 1,
      pageSize = 10,
      includeMeta = false,
    } = params;

    const cacheKey = `periodSummary:${ANALYTICS_CACHE_VERSION}:overview:${country}:${site}:${brand}:${startTime}:${endTime}:${timeSlotGranularity}:${current}:${pageSize}`;
    const latestCacheKey = `periodSummary:overview:${country}:${site}:${brand}:${startTime}:${endTime}:${timeSlotGranularity}:${current}:${pageSize}`;
    const periodSummaryCacheTtl =
      Number(process.env.ANALYTICS_PERIOD_SUMMARY_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      logger.info(`[缓存命中] getPeriodSummary 缓存键: ${cacheKey}`);
      return resolveCachedAnalyticsResult(cached, includeMeta);
    }
    const busyFallbackResult = await getBusyFallbackAnalyticsResult(
      latestCacheKey,
      includeMeta,
      getAnalyticsBusyContext(),
    );
    if (busyFallbackResult) {
      logger.warn(
        `[统计查询] getPeriodSummary busy fallback hit, country=${country}, site=${site}, brand=${brand}`,
      );
      return busyFallbackResult;
    }
    logger.info(
      `[缓存未命中] getPeriodSummary 缓存键: ${cacheKey}，将查询数据库`,
    );

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      timeSlotGranularity,
      startTime,
      endTime,
    );
    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);
    const queryTimeRange = buildQueryTimeRangeText(startTime, endTime);
    const safeCurrent = Math.max(1, Number(current) || 1);
    const safePageSize = Math.max(1, Number(pageSize) || 10);
    let sourceRows = [];
    let pageGroups = null;
    let source = 'raw';

    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        pageGroups = await MonitorHistory.getPeriodSummaryPageGroupsFromAgg({
          country,
          site,
          brand,
          startTime,
          endTime,
          sourceGranularity,
          current: safeCurrent,
          pageSize: safePageSize,
        });
        sourceRows = await MonitorHistory.getDurationSourceRowsFromAggForGroups(
          {
            startTime,
            endTime,
            sourceGranularity,
            groupList: pageGroups.list,
          },
        );
        logger.info('[统计查询] getPeriodSummary 使用聚合表');
        source = 'agg';
      } catch (error) {
        logger.warn(
          '[统计查询] getPeriodSummary 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        pageGroups = null;
        sourceRows = null;
      }
    }

    if (!pageGroups) {
      pageGroups = await MonitorHistory.getPeriodSummaryPageGroupsFromRaw({
        country,
        site,
        brand,
        startTime,
        endTime,
        current: safeCurrent,
        pageSize: safePageSize,
      });
      sourceRows = await MonitorHistory.getDurationSourceRowsFromRawForGroups({
        startTime,
        endTime,
        sourceGranularity,
        groupList: pageGroups.list,
      });
      source = 'raw';
    }

    const metricsByGroup = new Map(
      MonitorHistory.buildDurationRowsByGroup(sourceRows, {
        sourceGranularity,
        targetGranularity: sourceGranularity,
        queryStartDate,
        queryEndDate,
        buildGroupKey: (_, row) =>
          buildPeriodSummaryGroupKey(row.country, row.site, row.brand),
        buildGroupMeta: (_, row) => ({
          timeRange: queryTimeRange,
          country: row.country || '',
          site: row.site || '',
          brand: row.brand || '',
        }),
      }).map((item) => [
        buildPeriodSummaryGroupKey(item.country, item.site, item.brand),
        item,
      ]),
    );
    const list = (pageGroups.list || []).map((group) => {
      const groupKey = buildPeriodSummaryGroupKey(
        group.country,
        group.site,
        group.brand,
      );
      const metrics = metricsByGroup.get(groupKey);
      return {
        ...(metrics || {
          timeRange: queryTimeRange,
          country: group.country || '',
          site: group.site || '',
          brand: group.brand || '',
          totalDurationHours: 0,
          abnormalDurationHours: 0,
          normalDurationHours: 0,
          ratioAllAsin: 0,
          ratioAllTime: 0,
          globalPeakRate: 0,
          globalLowRate: 0,
          ratioHigh: 0,
          ratioLow: 0,
          totalChecks: 0,
          brokenCount: 0,
          totalAsinsDedup: 0,
          brokenAsinsDedup: 0,
          peakDurationHours: 0,
          peakAbnormalDurationHours: 0,
          lowDurationHours: 0,
          lowAbnormalDurationHours: 0,
        }),
        hasTimeSlotDetails: true,
      };
    });
    const finalResult = {
      list,
      total: Number(pageGroups.total) || 0,
      current: Number(pageGroups.current) || safeCurrent,
      pageSize: Number(pageGroups.pageSize) || safePageSize,
    };
    const generatedAt = formatDateToSqlText(new Date());

    await storeAnalyticsResult(
      cacheKey,
      latestCacheKey,
      finalResult,
      {
        source,
        generatedAt,
      },
      periodSummaryCacheTtl,
    );
    logger.info(
      `[缓存存储] getPeriodSummary 结果已缓存，键: ${cacheKey}，TTL: ${periodSummaryCacheTtl}ms`,
    );

    return finalizeAnalyticsResult(finalResult, {
      includeMeta,
      source,
      generatedAt,
    });
  }

  static async getPeriodSummaryTimeSlotDetails(params = {}) {
    const {
      country = '',
      site = '',
      brand = '',
      startTime = '',
      endTime = '',
      timeSlotGranularity = 'day',
      includeMeta = false,
    } = params;

    const cacheKey = `periodSummaryDetails:${ANALYTICS_CACHE_VERSION}:${country}:${site}:${brand}:${startTime}:${endTime}:${timeSlotGranularity}`;
    const ttlMs = Number(process.env.ANALYTICS_PERIOD_SUMMARY_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      return resolveCachedAnalyticsResult(cached, includeMeta);
    }

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      timeSlotGranularity,
      startTime,
      endTime,
    );
    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);
    const groupList = [
      {
        country,
        site,
        brand,
      },
    ];
    let sourceRows = [];
    let source = 'raw';

    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        sourceRows = await MonitorHistory.getDurationSourceRowsFromAggForGroups(
          {
            startTime,
            endTime,
            sourceGranularity,
            groupList,
          },
        );
        source = 'agg';
      } catch (error) {
        logger.warn(
          '[统计查询] getPeriodSummaryTimeSlotDetails 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        sourceRows = [];
      }
    }

    if (source === 'raw' || sourceRows.length === 0) {
      sourceRows = await MonitorHistory.getDurationSourceRowsFromRawForGroups({
        startTime,
        endTime,
        sourceGranularity,
        groupList,
      });
      source = 'raw';
    }

    const result = MonitorHistory.buildDurationRowsByGroup(sourceRows, {
      sourceGranularity,
      targetGranularity: timeSlotGranularity,
      queryStartDate,
      queryEndDate,
      buildGroupKey: (targetPeriod) => targetPeriod,
      buildGroupMeta: (targetPeriod) => ({
        timeSlot: targetPeriod,
      }),
    }).sort((left, right) =>
      String(left.timeSlot || '').localeCompare(String(right.timeSlot || '')),
    );
    const generatedAt = formatDateToSqlText(new Date());

    await storeAnalyticsResult(
      cacheKey,
      '',
      result,
      {
        source,
        generatedAt,
      },
      ttlMs,
    );

    return finalizeAnalyticsResult(result, {
      includeMeta,
      source,
      generatedAt,
    });
  }

  // 按国家统计ASIN时长（基于监控历史）
  static async getASINStatisticsByCountryFromAgg(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      sourceGranularity = 'day',
    } = params;
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const isCovered = await MonitorHistory.isAggTableCoveringRange(
      'monitor_history_agg',
      sourceGranularity,
      startTime,
      endTime,
      { country },
    );
    if (!isCovered) {
      throw new Error('聚合表覆盖不足，回退原始表: monitor_history_agg');
    }

    let whereClause = 'WHERE agg.granularity = ?';
    const conditions = [
      startTime || '1000-01-01 00:00:00',
      endTime || '9999-12-31 23:59:59',
      sourceGranularity,
    ];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND agg.country = ?';
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    const bucketHoursExpr = getAggBucketHoursSqlExpr(sourceGranularity, 'agg');
    const baseSql = `
      SELECT
        agg.country as group_key,
        agg.country as group_label,
        agg.asin_key,
        agg.check_count,
        agg.broken_count,
        agg.has_peak,
        ${bucketHoursExpr} as bucket_hours
      FROM monitor_history_agg agg
      ${whereClause}
    `;
    const sql = `
      ${getAggDurationCtesSql(baseSql)}
      SELECT
        asin_metrics.group_label as country,
        ${getDurationMetricsSqlSelect('asin_metrics')}
      FROM asin_metrics
      GROUP BY asin_metrics.group_key, asin_metrics.group_label
      ORDER BY abnormalDurationHours DESC, ratioAllTime DESC
    `;
    const rows = await query(sql, conditions);
    return rows.map((row) =>
      normalizeSqlDurationMetricRow(row, {
        country: row.country || '',
        total_checks: Number(row.totalChecks || 0),
        broken_count: Number(row.brokenCount || 0),
        normal_count: Math.max(
          0,
          Number(row.totalChecks || 0) - Number(row.brokenCount || 0),
        ),
      }),
    );
  }

  static async getASINStatisticsByCountry(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      includeMeta = false,
    } = params;
    const cacheKey = `asinStatisticsByCountry:${ANALYTICS_CACHE_VERSION}:${country}:${startTime}:${endTime}`;
    const latestCacheKey = `asinStatisticsByCountry:${country}`;
    const ttlMs = Number(process.env.ANALYTICS_ASIN_COUNTRY_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      return resolveCachedAnalyticsResult(cached, includeMeta);
      logger.debug(`[缓存命中] getASINStatisticsByCountry 缓存键: ${cacheKey}`);
      return cached;
    }

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      'day',
      startTime,
      endTime,
    );
    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);

    let sourceRows = null;
    let source = 'raw';
    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        sourceRows = await MonitorHistory.getASINStatisticsByCountryFromAgg({
          country,
          startTime,
          endTime,
          sourceGranularity,
        });
        source = 'agg';
      } catch (error) {
        logger.warn(
          '[统计查询] getASINStatisticsByCountry 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        sourceRows = null;
      }
    }

    if (!Array.isArray(sourceRows)) {
      sourceRows = await MonitorHistory.getDurationSourceRowsFromRaw({
        country,
        startTime,
        endTime,
        sourceGranularity,
      });
      source = 'raw';
    }

    const result =
      source === 'agg'
        ? sourceRows
        : MonitorHistory.buildDurationRowsByGroup(sourceRows, {
            sourceGranularity,
            targetGranularity: sourceGranularity,
            queryStartDate,
            queryEndDate,
            buildGroupKey: (_, row) => row.country || '',
            buildGroupMeta: (_, row) => ({
              country: row.country || '',
            }),
          })
            .map((item) => ({
              ...item,
              total_checks: item.totalChecks,
              broken_count: item.brokenCount,
              normal_count: Math.max(0, item.totalChecks - item.brokenCount),
            }))
            .sort((a, b) => {
              if (b.abnormalDurationHours !== a.abnormalDurationHours) {
                return b.abnormalDurationHours - a.abnormalDurationHours;
              }
              return b.ratioAllTime - a.ratioAllTime;
            });

    const generatedAt = formatDateToSqlText(new Date());
    await storeAnalyticsResult(
      cacheKey,
      latestCacheKey,
      result,
      {
        source,
        generatedAt,
      },
      ttlMs,
    );
    return finalizeAnalyticsResult(result, {
      includeMeta,
      source,
      generatedAt,
    });
    await analyticsCacheService.set(cacheKey, result, ttlMs);
    logger.debug(
      `[缓存存储] getASINStatisticsByCountry 结果已缓存，键: ${cacheKey}，TTL: ${ttlMs}ms`,
    );
    return result;
  }

  static async getASINStatisticsByVariantGroupFromAgg(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      sourceGranularity = 'day',
      limit = 10,
    } = params;
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 100));
    const config = MonitorHistory.getDurationSourceConfig(sourceGranularity);
    const aggTable = 'monitor_history_agg_variant_group';
    const isCovered = await MonitorHistory.isVariantGroupAggTableCoveringRange(
      sourceGranularity,
      startTime,
      endTime,
      country,
    );
    if (!isCovered) {
      throw new Error(`聚合表覆盖不足，回退原始表: ${aggTable}`);
    }

    let whereClause =
      "WHERE agg.granularity = ? AND agg.variant_group_id IS NOT NULL AND NULLIF(agg.asin_key, '') IS NOT NULL";
    const conditions = [
      startTime || '1000-01-01 00:00:00',
      endTime || '9999-12-31 23:59:59',
      sourceGranularity,
    ];

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND agg.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ' AND agg.country = ?';
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND agg.time_slot >= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND agg.time_slot <= DATE_FORMAT(?, '${config.slotWhereFormat}')`;
      conditions.push(endTime);
    }

    const bucketHoursExpr = getAggBucketHoursSqlExpr(sourceGranularity, 'agg');
    const sql = `
      WITH base AS (
        SELECT
          agg.variant_group_id as group_key,
          COALESCE(NULLIF(agg.variant_group_name, ''), '') as group_label,
          COALESCE(NULLIF(agg.country, ''), '') as country,
          agg.asin_key,
          agg.check_count,
          agg.broken_count,
          agg.has_peak,
          ${bucketHoursExpr} as bucket_hours
        FROM ${aggTable} agg
        ${whereClause}
      ),
      asin_metrics AS (
        SELECT
          base.group_key,
          base.asin_key,
          MIN(base.group_label) as group_label,
          MIN(base.country) as country,
          SUM(base.bucket_hours) as total_duration_hours,
          SUM(base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END) as abnormal_duration_hours,
          SUM(CASE WHEN base.has_peak = 1 THEN base.bucket_hours ELSE 0 END) as peak_duration_hours,
          SUM(CASE WHEN base.has_peak = 1 THEN base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END ELSE 0 END) as peak_abnormal_duration_hours,
          SUM(CASE WHEN base.has_peak = 0 THEN base.bucket_hours ELSE 0 END) as low_duration_hours,
          SUM(CASE WHEN base.has_peak = 0 THEN base.bucket_hours * CASE WHEN base.check_count > 0 THEN base.broken_count / base.check_count ELSE 0 END ELSE 0 END) as low_abnormal_duration_hours,
          SUM(base.check_count) as total_checks,
          SUM(base.broken_count) as broken_count
        FROM base
        WHERE base.bucket_hours > 0
        GROUP BY base.group_key, base.asin_key
      )
      SELECT
        asin_metrics.group_key as variant_group_id,
        MIN(asin_metrics.group_label) as variant_group_name,
        MIN(asin_metrics.country) as country,
        ${getDurationMetricsSqlSelect('asin_metrics')}
      FROM asin_metrics
      GROUP BY asin_metrics.group_key
      HAVING SUM(asin_metrics.abnormal_duration_hours) > 0
      ORDER BY abnormalDurationHours DESC, ratioAllTime DESC
      LIMIT ${safeLimit}
    `;

    const rows = await query(sql, conditions);
    return rows.map((row) =>
      normalizeSqlDurationMetricRow(row, {
        variant_group_id: row.variant_group_id || '',
        variant_group_name: row.variant_group_name || '',
        country: row.country || '',
        total_checks: Number(row.totalChecks || 0),
        broken_count: Number(row.brokenCount || 0),
        normal_count: Math.max(
          0,
          Number(row.totalChecks || 0) - Number(row.brokenCount || 0),
        ),
      }),
    );
  }

  // 按变体组统计ASIN时长（基于监控历史）
  static async getASINStatisticsByVariantGroup(params = {}) {
    const {
      country = '',
      startTime = '',
      endTime = '',
      limit = 10,
      includeMeta = false,
    } = params;
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 100));
    const cacheKey = `asinStatisticsByVariantGroup:${ANALYTICS_CACHE_VERSION}:${country}:${startTime}:${endTime}:${safeLimit}`;
    const latestCacheKey = `asinStatisticsByVariantGroup:${country}:${safeLimit}`;
    const ttlMs =
      Number(process.env.ANALYTICS_ASIN_VARIANT_GROUP_TTL_MS) || 300000;
    const cached = await analyticsCacheService.get(cacheKey);
    if (cached !== null) {
      logger.debug(
        `[缓存命中] getASINStatisticsByVariantGroup 缓存键: ${cacheKey}`,
      );
      return resolveCachedAnalyticsResult(cached, includeMeta);
    }

    const sourceGranularity = MonitorHistory.getDurationSourceGranularity(
      'day',
      startTime,
      endTime,
    );
    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);
    let sourceRows = null;
    let source = 'raw';
    const useAgg =
      process.env.ANALYTICS_AGG_ENABLED !== '0' &&
      MonitorHistory.canUseAggForRange(sourceGranularity, startTime, endTime);

    if (useAgg) {
      try {
        sourceRows =
          await MonitorHistory.getASINStatisticsByVariantGroupFromAgg({
            country,
            startTime,
            endTime,
            sourceGranularity,
            limit: safeLimit,
          });
        if (Array.isArray(sourceRows)) {
          source = 'agg';
        } else {
          sourceRows = null;
        }
        logger.info('[统计查询] getASINStatisticsByVariantGroup 使用聚合表');
      } catch (error) {
        logger.warn(
          '[统计查询] getASINStatisticsByVariantGroup 聚合表读取失败，回退原始表',
          error?.message || error,
        );
        sourceRows = null;
      }
    }

    if (!Array.isArray(sourceRows)) {
      sourceRows =
        await MonitorHistory.getVariantGroupDurationSourceRowsFromRaw({
          country,
          startTime,
          endTime,
          sourceGranularity,
        });
      source = 'raw';
    }

    const result =
      source === 'agg'
        ? sourceRows
        : MonitorHistory.buildDurationRowsByGroup(sourceRows, {
            sourceGranularity,
            targetGranularity: sourceGranularity,
            queryStartDate,
            queryEndDate,
            buildGroupKey: (_, row) => row.variant_group_id || '',
            buildGroupMeta: (_, row) => ({
              variant_group_id: row.variant_group_id || '',
              variant_group_name: row.variant_group_name || '',
              country: row.country || '',
            }),
          })
            .filter(
              (item) => item.variant_group_id && item.abnormalDurationHours > 0,
            )
            .map((item) => ({
              ...item,
              total_checks: item.totalChecks,
              broken_count: item.brokenCount,
              normal_count: Math.max(0, item.totalChecks - item.brokenCount),
            }))
            .sort((a, b) => {
              if (b.abnormalDurationHours !== a.abnormalDurationHours) {
                return b.abnormalDurationHours - a.abnormalDurationHours;
              }
              return b.ratioAllTime - a.ratioAllTime;
            })
            .slice(0, safeLimit);

    const generatedAt = formatDateToSqlText(new Date());
    await storeAnalyticsResult(
      cacheKey,
      latestCacheKey,
      result,
      {
        source,
        generatedAt,
      },
      ttlMs,
    );
    return finalizeAnalyticsResult(result, {
      includeMeta,
      source,
      generatedAt,
    });
  }

  // 获取异常时长统计
  static async getAbnormalDurationStatistics(params = {}) {
    const {
      asinIds = [],
      asinCodes = [],
      variantGroupId = '',
      country = '',
      startTime = '',
      endTime = '',
      includeSeries = '1',
      asinType = '',
      asinName = '',
      variantGroupName = '',
    } = params;
    const normalizedAsinIds = Array.isArray(asinIds)
      ? asinIds
      : String(asinIds || '')
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
    const normalizedAsinCodes = Array.isArray(asinCodes)
      ? asinCodes
      : String(asinCodes || '')
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
    const normalizedAsinType = asinType ? String(asinType).trim() : '';
    const shouldIncludeSeries = String(includeSeries || '1') !== '0';

    const queryStartDate = parseDateTimeInput(startTime);
    const queryEndDate = parseDateTimeInput(endTime);

    // 根据时间范围自动选择时间粒度
    let groupBy = 'day';
    let groupByExpr = 'DATE_FORMAT(mh.check_time, "%Y-%m-%d")';
    let defaultBucketDurationHours = 24;

    if (queryStartDate && queryEndDate && queryEndDate >= queryStartDate) {
      const diffHours =
        (queryEndDate.getTime() - queryStartDate.getTime()) / (1000 * 60 * 60);
      if (diffHours <= 7 * 24) {
        groupBy = 'hour';
        groupByExpr = 'DATE_FORMAT(mh.check_time, "%Y-%m-%d %H:00:00")';
        defaultBucketDurationHours = 1;
      } else if (diffHours <= 30 * 24) {
        groupBy = 'day';
        groupByExpr = 'DATE_FORMAT(mh.check_time, "%Y-%m-%d")';
        defaultBucketDurationHours = 24;
      } else {
        groupBy = 'week';
        groupByExpr =
          'CONCAT(SUBSTRING(YEARWEEK(mh.check_time, 3), 1, 4), "-", LPAD(SUBSTRING(YEARWEEK(mh.check_time, 3), 5), 2, "0"))';
        defaultBucketDurationHours = 24 * 7;
      }
    }

    if (
      queryStartDate &&
      queryEndDate &&
      (await MonitorHistory.canUseStatusIntervalForRange(startTime, endTime))
    ) {
      const intervalRows = await MonitorHistory.getAbnormalDurationIntervalRows(
        {
          asinIds: normalizedAsinIds,
          asinCodes: normalizedAsinCodes,
          variantGroupId,
          country,
          startTime,
          endTime,
          asinType: normalizedAsinType,
          asinName,
          variantGroupName,
        },
      );
      const summary = buildAbnormalDurationSummaryFromIntervals(
        intervalRows,
        startTime,
        endTime,
        queryStartDate,
        queryEndDate,
      );

      if (!shouldIncludeSeries) {
        return {
          timeGranularity: groupBy,
          data: [],
          summary,
        };
      }

      return {
        timeGranularity: groupBy,
        data: buildAbnormalDurationSeriesFromIntervals(
          intervalRows,
          groupBy,
          queryStartDate,
          queryEndDate,
        ),
        summary,
      };
    }

    // 构建WHERE条件
    let whereClause = 'WHERE 1=1';
    const conditions = [];

    if (variantGroupId) {
      whereClause += ` AND mh.variant_group_id = ?`;
      conditions.push(variantGroupId);
    }

    if (normalizedAsinIds.length > 0) {
      const placeholders = normalizedAsinIds.map(() => '?').join(',');
      whereClause += ` AND mh.asin_id IN (${placeholders})`;
      conditions.push(...normalizedAsinIds);
    }

    if (normalizedAsinCodes.length > 0) {
      const placeholders = normalizedAsinCodes.map(() => '?').join(',');
      whereClause += ` AND COALESCE(mh.asin_code, a.asin) IN (${placeholders})`;
      conditions.push(...normalizedAsinCodes);
    }

    if (variantGroupName) {
      whereClause += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
      conditions.push(`%${variantGroupName}%`);
    }

    if (asinName) {
      whereClause += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
      conditions.push(`%${asinName}%`);
    }

    if (normalizedAsinType) {
      if (normalizedAsinType === '1' || normalizedAsinType === 'MAIN_LINK') {
        whereClause += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
      } else if (
        normalizedAsinType === '2' ||
        normalizedAsinType === 'SUB_REVIEW'
      ) {
        whereClause += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
      } else {
        whereClause += ` AND a.asin_type = ?`;
        conditions.push(normalizedAsinType);
      }
    }

    if (country) {
      if (country === 'EU') {
        whereClause += ` AND COALESCE(mh.country, a.country) IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        whereClause += ` AND COALESCE(mh.country, a.country) = ?`;
        conditions.push(country);
      }
    }

    if (startTime) {
      whereClause += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      whereClause += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    const sql = `
      SELECT
        ${groupByExpr} as time_period,
        mh.asin_id,
        COALESCE(mh.asin_code, a.asin) as asin,
        COALESCE(mh.country, a.country) as country,
        COUNT(*) as total_checks,
        SUM(CASE WHEN mh.is_broken = 1 THEN 1 ELSE 0 END) as broken_count
      FROM monitor_history mh
      LEFT JOIN asins a ON a.id = mh.asin_id
      LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
      ${whereClause}
      AND mh.asin_id IS NOT NULL
      GROUP BY ${groupByExpr}, mh.asin_id, COALESCE(mh.asin_code, a.asin), COALESCE(mh.country, a.country)
      ORDER BY time_period ASC, country ASC, mh.asin_id ASC
    `;

    const results = await query(sql, conditions);

    // 处理数据：桶占比法（异常时长 = 桶时长 × 异常次数/总检查次数）
    const processedData = results.map((row) => {
      const brokenCount = Number(row.broken_count || 0);
      const totalChecks = Number(row.total_checks || 0);
      const { bucketStart, bucketEnd } = getBucketRangeByPeriod(
        row.time_period,
        groupBy,
      );

      let bucketDurationHours = defaultBucketDurationHours;
      if (bucketStart && bucketEnd) {
        if (queryStartDate && queryEndDate) {
          bucketDurationHours = calculateOverlapHours(
            bucketStart,
            bucketEnd,
            queryStartDate,
            queryEndDate,
          );
        } else {
          bucketDurationHours =
            (bucketEnd.getTime() - bucketStart.getTime()) / (1000 * 60 * 60);
        }
      }
      bucketDurationHours = clampValue(
        bucketDurationHours,
        0,
        Number.MAX_VALUE,
      );

      const abnormalRatioRaw =
        totalChecks > 0 ? clampValue(brokenCount / totalChecks, 0, 1) : 0;
      const abnormalDuration = clampValue(
        bucketDurationHours * abnormalRatioRaw,
        0,
        bucketDurationHours,
      );

      return {
        timePeriod: row.time_period,
        asinId: row.asin_id,
        asin: row.asin,
        country: row.country,
        abnormalDuration: Number(abnormalDuration.toFixed(4)),
        totalDuration: Number(bucketDurationHours.toFixed(4)),
        abnormalRatio: Number((abnormalRatioRaw * 100).toFixed(2)),
        brokenCount,
        totalChecks,
      };
    });

    const summary = buildAbnormalDurationSummary(
      processedData,
      startTime,
      endTime,
    );

    // 仅返回汇总，不返回序列明细（提升性能）
    if (!shouldIncludeSeries) {
      return {
        timeGranularity: groupBy,
        data: [],
        summary,
      };
    }

    // 需要序列时才做补零
    if (queryStartDate && queryEndDate) {
      const asinSet = new Set();
      processedData.forEach((item) => {
        if (item.asinId) {
          asinSet.add(
            JSON.stringify({
              asinId: item.asinId,
              asin: item.asin,
              country: item.country || '',
            }),
          );
        }
      });

      const timeSeries = [];
      const current = new Date(queryStartDate);
      if (groupBy === 'hour') {
        current.setMinutes(0, 0, 0);
      } else if (groupBy === 'day') {
        current.setHours(0, 0, 0, 0);
      } else if (groupBy === 'week') {
        const { year, week } = getISOWeekInfo(current);
        const weekStart = getISOWeekStartDate(year, week);
        current.setTime(weekStart.getTime());
      }

      while (current <= queryEndDate) {
        if (groupBy === 'hour') {
          timeSeries.push(formatDateToHourText(current));
          current.setHours(current.getHours() + 1);
        } else if (groupBy === 'day') {
          timeSeries.push(formatDateToDayText(current));
          current.setDate(current.getDate() + 1);
        } else if (groupBy === 'week') {
          timeSeries.push(formatISOWeekTextFromDate(current));
          current.setDate(current.getDate() + 7);
        }
      }

      const existingDataMap = new Map();
      processedData.forEach((item) => {
        existingDataMap.set(
          `${item.timePeriod}|${item.asinId}|${item.country || ''}`,
          item,
        );
      });

      const filledData = [];
      asinSet.forEach((asinKey) => {
        const { asinId, asin, country: asinCountry } = JSON.parse(asinKey);
        timeSeries.forEach((timePeriod) => {
          const dataKey = `${timePeriod}|${asinId}|${asinCountry || ''}`;
          const existingData = existingDataMap.get(dataKey);
          if (existingData) {
            filledData.push(existingData);
            return;
          }

          const { bucketStart, bucketEnd } = getBucketRangeByPeriod(
            timePeriod,
            groupBy,
          );
          const bucketDurationHours =
            bucketStart && bucketEnd
              ? calculateOverlapHours(
                  bucketStart,
                  bucketEnd,
                  queryStartDate,
                  queryEndDate,
                )
              : defaultBucketDurationHours;

          filledData.push({
            timePeriod,
            asinId,
            asin,
            country: asinCountry,
            abnormalDuration: 0,
            totalDuration: Number(bucketDurationHours.toFixed(4)),
            abnormalRatio: 0,
            brokenCount: 0,
            totalChecks: 0,
          });
        });
      });

      // 没有ASIN时返回空序列占位（兼容旧逻辑）
      if (filledData.length === 0 && timeSeries.length > 0) {
        timeSeries.forEach((timePeriod) => {
          const { bucketStart, bucketEnd } = getBucketRangeByPeriod(
            timePeriod,
            groupBy,
          );
          const bucketDurationHours =
            bucketStart && bucketEnd
              ? calculateOverlapHours(
                  bucketStart,
                  bucketEnd,
                  queryStartDate,
                  queryEndDate,
                )
              : defaultBucketDurationHours;
          filledData.push({
            timePeriod,
            asinId: null,
            asin: null,
            country: null,
            abnormalDuration: 0,
            totalDuration: Number(bucketDurationHours.toFixed(4)),
            abnormalRatio: 0,
            brokenCount: 0,
            totalChecks: 0,
          });
        });
      }

      return {
        timeGranularity: groupBy,
        data: filledData,
        summary,
      };
    }

    return {
      timeGranularity: groupBy,
      data: processedData,
      summary,
    };
  }

  // 更新监控历史记录的通知状态
  // 更新指定国家、检查时间段内，异常（is_broken = 1）的监控历史记录的通知状态
  static async updateNotificationStatusByRange(
    country,
    startTime,
    endTime,
    notificationSent = 1,
  ) {
    if (!country || !startTime || !endTime) {
      return 0;
    }

    const startDate =
      startTime instanceof Date ? startTime : new Date(startTime);
    const endDate = endTime instanceof Date ? endTime : new Date(endTime);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return 0;
    }

    const rangeStart = startDate <= endDate ? startDate : endDate;
    const rangeEnd = startDate <= endDate ? endDate : startDate;
    const normalizedRangeStart = new Date(rangeStart);
    const normalizedRangeEnd = new Date(rangeEnd);

    normalizedRangeStart.setMilliseconds(0);
    normalizedRangeEnd.setMilliseconds(0);

    const result = await query(
      `UPDATE monitor_history
       SET notification_sent = ?
       WHERE country = ?
         AND check_time >= ?
         AND check_time <= ?
         AND is_broken = 1
         AND notification_sent = 0`,
      [
        notificationSent ? 1 : 0,
        country,
        formatDateToSqlText(normalizedRangeStart),
        formatDateToSqlText(normalizedRangeEnd),
      ],
    );

    cacheService.deleteByPrefix('monitorHistoryCount:');
    void cacheService.deleteByPrefixAsync('monitorHistoryCount:');

    return result.affectedRows || 0;
  }

  // 兼容旧调用：按单个检查时间点更新通知状态
  static async updateNotificationStatus(
    country,
    checkTime,
    notificationSent = 1,
  ) {
    // 将 checkTime 转换为 Date 对象（如果还不是）
    const checkTimeDate =
      checkTime instanceof Date ? checkTime : new Date(checkTime);

    // 计算时间范围：从检查时间前1分钟到后2分钟（允许一定的误差）
    const timeStart = new Date(checkTimeDate.getTime() - 60 * 1000); // 前1分钟
    const timeEnd = new Date(checkTimeDate.getTime() + 2 * 60 * 1000); // 后2分钟

    return await MonitorHistory.updateNotificationStatusByRange(
      country,
      timeStart,
      timeEnd,
      notificationSent,
    );
  }

  // 查询ASIN状态变动记录
  // 使用窗口函数 LAG 来识别状态变化
  static async findStatusChanges(params = {}) {
    const {
      variantGroupId = '',
      asinId = '',
      asin = '',
      variantGroupName = '',
      asinName = '',
      asinType = '',
      country = '',
      checkType = '',
      startTime = '',
      endTime = '',
      current = 1,
      pageSize = 10,
      skipCount = false,
    } = params;
    const normalizedAsinType = asinType ? String(asinType).trim() : '';
    const includeAsinRowsForGroupFilter =
      checkType === 'GROUP' && (variantGroupId || variantGroupName);
    const effectiveCheckType = includeAsinRowsForGroupFilter ? '' : checkType;

    // 构建基础查询，使用窗口函数识别状态变化
    let sql = `
      WITH status_history AS (
        SELECT
          mh.id,
          mh.variant_group_id,
          mh.asin_id,
          mh.check_type,
          mh.country,
          mh.is_broken,
          mh.check_time,
          mh.check_result,
          mh.notification_sent,
          mh.create_time,
          COALESCE(mh.variant_group_name, vg.name) as variant_group_name,
          COALESCE(mh.asin_code, a.asin) as asin,
          COALESCE(mh.asin_name, a.name) as asin_name,
          a.asin_type as asin_type,
          LAG(mh.is_broken) OVER (
            PARTITION BY mh.asin_id, mh.country
            ORDER BY mh.check_time, mh.id
          ) as prev_is_broken
        FROM monitor_history mh
        LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
        LEFT JOIN asins a ON a.id = mh.asin_id
        WHERE 1=1
    `;
    const conditions = [];

    if (variantGroupId) {
      sql += ` AND mh.variant_group_id = ?`;
      conditions.push(variantGroupId);
    }

    if (asinId) {
      sql += ` AND mh.asin_id = ?`;
      conditions.push(asinId);
    }

    if (asin) {
      if (Array.isArray(asin) && asin.length > 0) {
        const placeholders = asin.map(() => '?').join(',');
        sql += ` AND (COALESCE(mh.asin_code, a.asin) IN (${placeholders}))`;
        conditions.push(...asin);
      } else if (typeof asin === 'string') {
        sql += ` AND (COALESCE(mh.asin_code, a.asin) LIKE ?)`;
        conditions.push(`%${asin}%`);
      }
    }

    if (variantGroupName) {
      sql += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
      conditions.push(`%${variantGroupName}%`);
    }

    if (asinName) {
      sql += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
      conditions.push(`%${asinName}%`);
    }

    if (normalizedAsinType) {
      if (normalizedAsinType === '1' || normalizedAsinType === 'MAIN_LINK') {
        sql += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
      } else if (
        normalizedAsinType === '2' ||
        normalizedAsinType === 'SUB_REVIEW'
      ) {
        sql += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
      } else {
        sql += ` AND a.asin_type = ?`;
        conditions.push(normalizedAsinType);
      }
    }

    if (country) {
      if (country === 'EU') {
        sql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
      } else {
        sql += ` AND mh.country = ?`;
        conditions.push(country);
      }
    }

    if (effectiveCheckType) {
      sql += ` AND mh.check_type = ?`;
      conditions.push(effectiveCheckType);
    }

    if (startTime) {
      sql += ` AND mh.check_time >= ?`;
      conditions.push(startTime);
    }

    if (endTime) {
      sql += ` AND mh.check_time <= ?`;
      conditions.push(endTime);
    }

    // 只选择状态发生变化的记录（排除第一条记录，因为 prev_is_broken 为 NULL）
    sql += `
      )
      SELECT * FROM status_history
      WHERE prev_is_broken IS NOT NULL
        AND prev_is_broken != is_broken
      ORDER BY check_time DESC, id DESC
    `;

    let total = null;
    if (!skipCount) {
      // 计算总数（先查询总数）
      const countKey = `statusChangesCount:${variantGroupId || 'ALL'}:${
        asinId || 'ALL'
      }:${asin || 'ALL'}:${variantGroupName || 'ALL'}:${asinName || 'ALL'}:${
        normalizedAsinType || 'ALL'
      }:${country || 'ALL'}:${effectiveCheckType || 'ALL'}:${
        startTime || 'ALL'
      }:${endTime || 'ALL'}`;
      total = await cacheService.getAsync(countKey);
      if (total === null) {
        let countSql = `
          WITH status_history AS (
            SELECT
              mh.id,
              mh.asin_id,
              mh.country,
              mh.is_broken,
              LAG(mh.is_broken) OVER (
                PARTITION BY mh.asin_id, mh.country
                ORDER BY mh.check_time, mh.id
              ) as prev_is_broken
            FROM monitor_history mh
        `;
        if (variantGroupName) {
          countSql += ` LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id`;
        }
        if (asin || asinName || normalizedAsinType) {
          countSql += ` LEFT JOIN asins a ON a.id = mh.asin_id`;
        }
        countSql += ` WHERE 1=1`;
        const countConditions = [];

        if (variantGroupId) {
          countSql += ` AND mh.variant_group_id = ?`;
          countConditions.push(variantGroupId);
        }

        if (asinId) {
          countSql += ` AND mh.asin_id = ?`;
          countConditions.push(asinId);
        }

        if (asin) {
          if (Array.isArray(asin) && asin.length > 0) {
            const placeholders = asin.map(() => '?').join(',');
            countSql += ` AND (COALESCE(mh.asin_code, a.asin) IN (${placeholders}))`;
            countConditions.push(...asin);
          } else if (typeof asin === 'string') {
            countSql += ` AND (COALESCE(mh.asin_code, a.asin) LIKE ?)`;
            countConditions.push(`%${asin}%`);
          }
        }

        if (variantGroupName) {
          countSql += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
          countConditions.push(`%${variantGroupName}%`);
        }

        if (asinName) {
          countSql += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
          countConditions.push(`%${asinName}%`);
        }

        if (normalizedAsinType) {
          if (
            normalizedAsinType === '1' ||
            normalizedAsinType === 'MAIN_LINK'
          ) {
            countSql += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
          } else if (
            normalizedAsinType === '2' ||
            normalizedAsinType === 'SUB_REVIEW'
          ) {
            countSql += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
          } else {
            countSql += ` AND a.asin_type = ?`;
            countConditions.push(normalizedAsinType);
          }
        }

        if (country) {
          if (country === 'EU') {
            countSql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
          } else {
            countSql += ` AND mh.country = ?`;
            countConditions.push(country);
          }
        }

        if (effectiveCheckType) {
          countSql += ` AND mh.check_type = ?`;
          countConditions.push(effectiveCheckType);
        }

        if (startTime) {
          countSql += ` AND mh.check_time >= ?`;
          countConditions.push(startTime);
        }

        if (endTime) {
          countSql += ` AND mh.check_time <= ?`;
          countConditions.push(endTime);
        }

        countSql += `
          )
          SELECT COUNT(*) as total FROM status_history
          WHERE prev_is_broken IS NOT NULL
            AND prev_is_broken != is_broken
        `;

        const countResult = await query(countSql, countConditions);
        total = countResult[0]?.total || 0;
        await cacheService.setAsync(countKey, total, 60 * 1000);
      }
    }

    // 分页
    const offset = (Number(current) - 1) * Number(pageSize);
    const limit = Number(pageSize);
    sql += ` LIMIT ${limit} OFFSET ${offset}`;

    const list = await query(sql, conditions);

    // 转换字段名
    const formattedList = list.map((item) => ({
      ...item,
      checkTime: item.check_time,
      checkType: item.check_type,
      isBroken: item.is_broken,
      checkResult: item.check_result,
      prevIsBroken: item.prev_is_broken,
      notificationSent: item.notification_sent,
      variantGroupName: item.variant_group_name,
      asinName: item.asin_name,
      asinType: item.asin_type,
      createTime: item.create_time,
      statusChange: item.prev_is_broken === 0 ? '正常→异常' : '异常→正常',
    }));

    return {
      list: formattedList,
      total: skipCount ? null : total,
      current: Number(current),
      pageSize: Number(pageSize),
    };
  }

  // 流式查询状态变动记录（用于大数据量导出）
  // 使用分页批量查询，避免一次性加载所有数据
  static async findStatusChangesStream(params = {}, onRow, batchSize = 10000) {
    const {
      variantGroupId = '',
      asinId = '',
      asin = '',
      variantGroupName = '',
      asinName = '',
      asinType = '',
      country = '',
      checkType = '',
      startTime = '',
      endTime = '',
    } = params;
    const normalizedAsinType = asinType ? String(asinType).trim() : '';
    const includeAsinRowsForGroupFilter =
      checkType === 'GROUP' && (variantGroupId || variantGroupName);
    const effectiveCheckType = includeAsinRowsForGroupFilter ? '' : checkType;

    // 先获取总数
    const countKey = `statusChangesCount:${variantGroupId || 'ALL'}:${
      asinId || 'ALL'
    }:${asin || 'ALL'}:${variantGroupName || 'ALL'}:${asinName || 'ALL'}:${
      normalizedAsinType || 'ALL'
    }:${country || 'ALL'}:${effectiveCheckType || 'ALL'}:${
      startTime || 'ALL'
    }:${endTime || 'ALL'}`;
    let total = await cacheService.getAsync(countKey);

    if (total === null) {
      // 使用与 findStatusChanges 相同的计数逻辑
      let countSql = `
        WITH status_history AS (
          SELECT
            mh.id,
            mh.asin_id,
            mh.country,
            mh.is_broken,
            LAG(mh.is_broken) OVER (
              PARTITION BY mh.asin_id, mh.country
              ORDER BY mh.check_time, mh.id
            ) as prev_is_broken
          FROM monitor_history mh
      `;
      if (variantGroupName) {
        countSql += ` LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id`;
      }
      if (asin || asinName || normalizedAsinType) {
        countSql += ` LEFT JOIN asins a ON a.id = mh.asin_id`;
      }
      countSql += ` WHERE 1=1`;
      const countConditions = [];

      if (variantGroupId) {
        countSql += ` AND mh.variant_group_id = ?`;
        countConditions.push(variantGroupId);
      }

      if (asinId) {
        countSql += ` AND mh.asin_id = ?`;
        countConditions.push(asinId);
      }

      if (asin) {
        if (Array.isArray(asin) && asin.length > 0) {
          const placeholders = asin.map(() => '?').join(',');
          countSql += ` AND (COALESCE(mh.asin_code, a.asin) IN (${placeholders}))`;
          countConditions.push(...asin);
        } else if (typeof asin === 'string') {
          countSql += ` AND (COALESCE(mh.asin_code, a.asin) LIKE ?)`;
          countConditions.push(`%${asin}%`);
        }
      }

      if (variantGroupName) {
        countSql += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
        countConditions.push(`%${variantGroupName}%`);
      }

      if (asinName) {
        countSql += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
        countConditions.push(`%${asinName}%`);
      }

      if (normalizedAsinType) {
        if (normalizedAsinType === '1' || normalizedAsinType === 'MAIN_LINK') {
          countSql += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
        } else if (
          normalizedAsinType === '2' ||
          normalizedAsinType === 'SUB_REVIEW'
        ) {
          countSql += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
        } else {
          countSql += ` AND a.asin_type = ?`;
          countConditions.push(normalizedAsinType);
        }
      }

      if (country) {
        if (country === 'EU') {
          countSql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
        } else {
          countSql += ` AND mh.country = ?`;
          countConditions.push(country);
        }
      }

      if (effectiveCheckType) {
        countSql += ` AND mh.check_type = ?`;
        countConditions.push(effectiveCheckType);
      }

      if (startTime) {
        countSql += ` AND mh.check_time >= ?`;
        countConditions.push(startTime);
      }

      if (endTime) {
        countSql += ` AND mh.check_time <= ?`;
        countConditions.push(endTime);
      }

      countSql += `
        )
        SELECT COUNT(*) as total FROM status_history
        WHERE prev_is_broken IS NOT NULL
          AND prev_is_broken != is_broken
      `;

      const countResult = await query(countSql, countConditions);
      total = countResult[0]?.total || 0;
      await cacheService.setAsync(countKey, total, 60 * 1000);
    }

    // 分页批量查询
    const totalPages = Math.ceil(total / batchSize);
    for (let page = 1; page <= totalPages; page++) {
      const offset = (page - 1) * batchSize;
      const limit = batchSize;

      let sql = `
        WITH status_history AS (
          SELECT
            mh.id,
            mh.variant_group_id,
            mh.asin_id,
            mh.check_type,
            mh.country,
            mh.is_broken,
            mh.check_time,
            mh.check_result,
            mh.notification_sent,
            mh.create_time,
            COALESCE(mh.variant_group_name, vg.name) as variant_group_name,
            COALESCE(mh.asin_code, a.asin) as asin,
            COALESCE(mh.asin_name, a.name) as asin_name,
            a.asin_type as asin_type,
            LAG(mh.is_broken) OVER (
              PARTITION BY mh.asin_id, mh.country
              ORDER BY mh.check_time, mh.id
            ) as prev_is_broken
          FROM monitor_history mh
          LEFT JOIN variant_groups vg ON vg.id = mh.variant_group_id
          LEFT JOIN asins a ON a.id = mh.asin_id
          WHERE 1=1
      `;
      const conditions = [];

      if (variantGroupId) {
        sql += ` AND mh.variant_group_id = ?`;
        conditions.push(variantGroupId);
      }

      if (asinId) {
        sql += ` AND mh.asin_id = ?`;
        conditions.push(asinId);
      }

      if (asin) {
        if (Array.isArray(asin) && asin.length > 0) {
          const placeholders = asin.map(() => '?').join(',');
          sql += ` AND (COALESCE(mh.asin_code, a.asin) IN (${placeholders}))`;
          conditions.push(...asin);
        } else if (typeof asin === 'string') {
          sql += ` AND (COALESCE(mh.asin_code, a.asin) LIKE ?)`;
          conditions.push(`%${asin}%`);
        }
      }

      if (variantGroupName) {
        sql += ` AND (COALESCE(mh.variant_group_name, vg.name) LIKE ?)`;
        conditions.push(`%${variantGroupName}%`);
      }

      if (asinName) {
        sql += ` AND (COALESCE(mh.asin_name, a.name) LIKE ?)`;
        conditions.push(`%${asinName}%`);
      }

      if (normalizedAsinType) {
        if (normalizedAsinType === '1' || normalizedAsinType === 'MAIN_LINK') {
          sql += ` AND a.asin_type IN ('1', 'MAIN_LINK')`;
        } else if (
          normalizedAsinType === '2' ||
          normalizedAsinType === 'SUB_REVIEW'
        ) {
          sql += ` AND a.asin_type IN ('2', 'SUB_REVIEW')`;
        } else {
          sql += ` AND a.asin_type = ?`;
          conditions.push(normalizedAsinType);
        }
      }

      if (country) {
        if (country === 'EU') {
          sql += ` AND mh.country IN ('UK', 'DE', 'FR', 'IT', 'ES')`;
        } else {
          sql += ` AND mh.country = ?`;
          conditions.push(country);
        }
      }

      if (effectiveCheckType) {
        sql += ` AND mh.check_type = ?`;
        conditions.push(effectiveCheckType);
      }

      if (startTime) {
        sql += ` AND mh.check_time >= ?`;
        conditions.push(startTime);
      }

      if (endTime) {
        sql += ` AND mh.check_time <= ?`;
        conditions.push(endTime);
      }

      sql += `
        )
        SELECT * FROM status_history
        WHERE prev_is_broken IS NOT NULL
          AND prev_is_broken != is_broken
        ORDER BY check_time DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      `;

      const rows = await query(sql, conditions);

      // 处理每一行
      for (const row of rows) {
        const formattedRow = {
          ...row,
          checkTime: row.check_time,
          checkType: row.check_type,
          isBroken: row.is_broken,
          checkResult: row.check_result,
          prevIsBroken: row.prev_is_broken,
          notificationSent: row.notification_sent,
          variantGroupName: row.variant_group_name,
          asinName: row.asin_name,
          asinType: row.asin_type,
          createTime: row.create_time,
          statusChange: row.prev_is_broken === 0 ? '正常→异常' : '异常→正常',
        };
        await onRow(formattedRow);
      }
    }
  }
}

module.exports = MonitorHistory;
