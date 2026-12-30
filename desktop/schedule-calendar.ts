import type { ScheduleCadence, ScheduleInput } from './shared.js'

export function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime())
}

function fields(value: unknown, names: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name))
}

function validateCadence(value: unknown): ScheduleCadence {
  if (fields(value, ['kind', 'at']) && value.kind === 'once' && isTimestamp(value.at)) {
    return { kind: 'once', at: value.at }
  }
  if (fields(value, ['kind', 'minutes']) && value.kind === 'interval') {
    const minutes = value.minutes
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 525600) {
      throw new Error('间隔应为 1 到 525600 之间的整数分钟')
    }
    return { kind: 'interval', minutes }
  }
  if (fields(value, ['kind', 'time']) || fields(value, ['kind', 'time', 'days'])) {
    const { kind, time, days } = value
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('请输入有效的本地时间')
    if (kind === 'daily' && !Object.hasOwn(value, 'days')) return { kind, time }
    if (kind === 'weekly') {
      if (!Array.isArray(days) || !days.length || days.length > 7 || new Set(days).size !== days.length ||
          !Array.from(days).every(day => Number.isInteger(day) && day >= 0 && day <= 6)) {
        throw new Error('请选择有效的星期，至少一天')
      }
      return { kind, time, days: [...days] }
    }
  }
  throw new Error('定时任务的执行时间无效')
}

/** Validate only the user-editable fields. IDs, history and due times belong to the host. */
export function validateScheduleInput(value: unknown): ScheduleInput {
  if (!fields(value, ['name', 'prompt', 'cadence'])) throw new Error('定时任务字段无效')
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : ''
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('请填写 1 至 80 个字符的任务名称')
  if (!prompt || prompt.length > 32000 || prompt.includes('\0')) throw new Error('请填写 1 至 32000 个字符的任务内容')
  return { name, prompt, cadence: validateCadence(value.cadence) }
}

/** First occurrence strictly after the given instant. Skip missed intervals without shifting their anchor. */
export function nextRun(cadence: ScheduleCadence, after: number, previous?: number): number | null {
  if (cadence.kind === 'once') return cadence.at > after ? cadence.at : null
  if (cadence.kind === 'interval') {
    const period = cadence.minutes * 60_000
    const anchor = previous ?? after
    return anchor + Math.max(0, Math.floor((after - anchor) / period) + 1) * period
  }
  const [hours, minutes] = cadence.time.split(':').map(Number)
  // Use local calendar dates rather than 24-hour jumps. For DST gaps Date
  // advances through the gap, and for a repeated wall time it picks the first.
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(after)
    day.setDate(day.getDate() + offset)
    day.setHours(hours, minutes, 0, 0)
    if (day.getTime() > after && (cadence.kind === 'daily' || cadence.days.includes(day.getDay()))) return day.getTime()
  }
  return null
}
