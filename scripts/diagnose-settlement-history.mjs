#!/usr/bin/env node
/*
 * 结汇历史数据诊断（**只读，绝不写库**）
 *
 * 用途：在决定是否修正历史结汇数据之前，先看清楚每一代单据的偏差。
 *
 * 用法（需提供 DATABASE_URL）：
 *   PowerShell:  $env:DATABASE_URL="postgresql://..."; node scripts/diagnose-settlement-history.mjs
 *   Railway:     railway run node scripts/diagnose-settlement-history.mjs
 *
 * 输出的三代单据：
 *   A 代：本次口径修改(f96026b)之前的单据，total_deducted 为 NULL
 *         其中又分两种：
 *           A1 更早：核销基数=贷方-借方（余额已正确扣满），但折算额=(贷方-借方)×系数×汇率（税额按净额算）
 *           A2 今日中间态：核销基数=贷方×系数-借方（余额少扣了扣除部分），折算额=(该值)×汇率
 *   B 代：当前口径，total_deducted 非 NULL（正确）
 *
 * 判定 A1/A2 无法从数据本身区分（都没有 total_deducted），
 * 只能按 created_at 与部署时间对比，因此脚本会同时给出两种重算结果供你选择。
 */
import { query, closePool } from '../src/server/db.js'

const round2 = n => Math.round(Number(n || 0) * 100) / 100
const money = n => Number(n || 0).toFixed(2)

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('ERROR: 请先设置 DATABASE_URL（本脚本只读，但仍需连接串）')
    process.exit(1)
  }
  console.log('=== 结汇历史数据诊断（只读）===\n')

  // 1) 总量概览
  const overview = await query(`
    select
      count(*) as 总单数,
      count(*) filter (where total_deducted is null) as 未带扣除字段_历史单,
      count(*) filter (where total_deducted is not null) as 新口径单,
      min(created_at) as 最早,
      max(created_at) as 最近
    from fx_settlements
  `)
  const o = overview.rows[0]
  console.log('【概览】')
  console.log('  总单数: ' + o.总单数 + '（历史单 ' + o.未带扣除字段_历史单 + ' / 新口径单 ' + o.新口径单 + '）')
  console.log('  时间范围: ' + o.最早 + ' ~ ' + o.最近 + '\n')

  // 2) 逐单重算：以 transactions 表为准
  const detail = await query(`
    with item_base as (
      select
        i.settlement_id,
        count(*) as 明细行数,
        sum(coalesce(t.credit_amount,0) - coalesce(t.debit_amount,0)) as 核销基数_应为,
        sum(coalesce(t.credit_amount,0)) as 贷方合计
      from fx_settlement_items i
      left join transactions t on t.id = i.transaction_id
      group by i.settlement_id
    )
    select
      s.id, s.bill_no, s.customer_id, s.customer_name, s.settle_date, s.created_at,
      s.rate, s.customer_tax_rate,
      s.total_base as 存_核销基数,
      s.total_settled as 存_折算额,
      s.total_deducted,
      ib.核销基数_应为,
      ib.贷方合计,
      ib.明细行数
    from fx_settlements s
    left join item_base ib on ib.settlement_id = s.id
    order by s.id asc
  `)

  const rows = detail.rows.map(r => {
    const pct = Number(r.customer_tax_rate || 0)
    const factor = Math.max(0, Math.min(1, Math.round((1 - pct / 100) * 1000) / 1000))
    const baseShould = round2(r.核销基数_应为)          // 贷方 - 借方
    const deductedShould = round2(Number(r.贷方合计 || 0) * (1 - factor))
    const settleable = round2(baseShould - deductedShould)
    const settledNew = Math.round(settleable * Number(r.rate || 0))   // 新口径折算额
    return {
      ...r,
      factor: factor,
      baseShould,
      deductedShould,
      settleable,
      settledNew,
      存base: round2(r.存_核销基数),
      存settled: round2(r.存_折算额),
      差额_base: round2(baseShould - round2(r.存_核销基数)),
      差额_settled: settledNew - Math.round(Number(r.存_折算额 || 0)),
    }
  })

  const hist = rows.filter(r => r.total_deducted === null)
  const fresh = rows.filter(r => r.total_deducted !== null)

  console.log('【新口径单据（无需处理）】共 ' + fresh.length + ' 单\n')

  if (!hist.length) {
    console.log('【历史单据】无 —— 所有单据都是新口径，不需要修正。')
  } else {
    const needBase = hist.filter(r => Math.abs(r.差额_base) > 0.005)
    const needSettled = hist.filter(r => Math.abs(r.差额_settled) > 0)
    const sumBase = round2(needBase.reduce((s, r) => s + r.差额_base, 0))
    const sumSettled = needSettled.reduce((s, r) => s + r.差额_settled, 0)

    console.log('【历史单据】共 ' + hist.length + ' 单')
    console.log('  核销基数需要调整的单据: ' + needBase.length + ' 单，合计需多扣 MYR: ' + money(sumBase))
    console.log('  按新口径重算后折算额会变化的单据: ' + needSettled.length + ' 单，CNY 合计变化: ' + money(sumSettled))
    console.log('  （说明：核销基数差异 = 税率扣除残留；折算额差异来自「税额是否按净额计算」）\n')

    console.log('【受影响的客户（按 MYR 核销基数差额排序，前 20）】')
    const byCust = new Map()
    for (const r of needBase) {
      const k = r.customer_id
      const cur = byCust.get(k) || { name: r.customer_name, base: 0, cnt: 0 }
      cur.base = round2(cur.base + r.差额_base)
      cur.cnt += 1
      byCust.set(k, cur)
    }
    const sorted = [...byCust.entries()].sort((a, b) => b[1].base - a[1].base).slice(0, 20)
    for (const [cid, v] of sorted) {
      console.log('  客户#' + cid + ' ' + (v.name || '') + '  需补扣 MYR ' + money(v.base) + '（' + v.cnt + ' 单）')
    }

    console.log('\n【差异最大的 10 张历史单据】')
    const worst = [...hist].sort((a, b) => Math.abs(b.差额_base) - Math.abs(a.差额_base)).slice(0, 10)
    for (const r of worst) {
      console.log('  单#' + r.id + ' ' + (r.bill_no || '') + ' 客户#' + r.customer_id +
        ' 税率' + r.customer_tax_rate + '% 核销基数 存=' + money(r.存base) + ' 应为=' + money(r.baseShould) +
        ' 差=' + money(r.差额_base) + ' | 折算 存=' + money(r.存settled) + ' 应为=' + r.settledNew)
    }
  }

  console.log('\n=== 本脚本未修改任何数据 ===')
  console.log('如需修正，请先备份数据库，再选择修正范围（是否同时修正折算额），由人工执行 SQL。')
  await closePool()
}

main().catch(async (e) => {
  console.error('诊断失败:', e?.message || e)
  try { await closePool() } catch {}
  process.exit(1)
})
