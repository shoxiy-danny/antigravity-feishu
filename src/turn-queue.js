// 每会话的消息调度器：连发附件短窗聚合（纯文字零延迟）+ 运行中优先插话（不可插话时排队）+ /stop 清空。

function mergeItems(items) {
  const texts = []
  const blocks = []
  let isUserTurn = false
  let override = null
  let standalone = false
  for (const it of items) {
    if (it.text) texts.push(it.text)
    if (Array.isArray(it.blocks) && it.blocks.length) blocks.push(...it.blocks)
    if (it.isUserTurn !== false) isUserTurn = true
    if (it.override) override = it.override
    if (it.standalone) standalone = true
  }
  return {
    text: texts.join('\n\n'),
    blocks,
    override,
    standalone,
    isUserTurn,
  }
}

export function createChatScheduler({
  burstWaitMs = 1500,
  maxBurstMs = 4000,
  onDispatch,
  onSteer = null,
  canSteer = null,
  onQueued = () => {},
} = {}) {
  const chats = new Map()

  function stateOf(chatId) {
    let st = chats.get(chatId)
    if (!st) {
      st = { running: false, burst: null, queue: [] }
      chats.set(chatId, st)
    }
    return st
  }

  function clearBurstTimer(st) {
    if (st?.burst?.timer) {
      clearTimeout(st.burst.timer)
      st.burst.timer = null
    }
  }

  function shouldSteerItem(chatId, item) {
    if (typeof onSteer !== 'function') return false
    if (item?.override || item?.standalone) return false
    if (typeof canSteer === 'function') return Boolean(canSteer(chatId, item))
    return true
  }

  function deliver(chatId, items) {
    const st = stateOf(chatId)
    const batch = mergeItems(items)
    if (st.running) {
      if (items.every((it) => shouldSteerItem(chatId, it))) {
        const ok = onSteer(chatId, batch)
        if (ok !== false) return { status: 'steered' }
      }
      st.queue.push(batch)
      onQueued(chatId, st.queue.length, batch)
      return { status: 'queued', size: st.queue.length }
    }
    dispatch(chatId, batch)
    return { status: 'dispatched' }
  }

  function flushBurst(chatId) {
    const st = chats.get(chatId)
    if (!st?.burst) return null
    clearBurstTimer(st)
    const items = st.burst.items
    st.burst = null
    if (!items.length) return null
    return deliver(chatId, items)
  }

  function dispatch(chatId, batch) {
    const st = stateOf(chatId)
    st.running = true
    Promise.resolve()
      .then(() => onDispatch(chatId, batch))
      .catch(() => {})
      .finally(() => {
        st.running = false
        if (!st.queue.length) return
        const first = st.queue.shift()
        const group = [first]
        // 连续普通排队消息自动合并为一轮；带单轮模型覆盖或独立命令的保持独立顺序
        if (!first.override && !first.standalone) {
          while (st.queue.length && !st.queue[0].override && !st.queue[0].standalone) {
            group.push(st.queue.shift())
          }
        }
        dispatch(chatId, mergeItems(group))
      })
  }

  function enqueue(chatId, item) {
    const st = stateOf(chatId)

    if (st.burst) {
      const prevOverride = st.burst.items[0]?.override?.modelId || ''
      const curOverride = item.override?.modelId || ''
      const burstOnlyAttachments = !prevOverride && st.burst.items.every((x) => !x.text)
      // 独立斜杠命令（如 /compact /bye）不与前面未发完的附件混批；
      // 刚连发了几张纯图，紧接着打 "/opus 对比一下"：并入同一批交给临时模型看图
      if (item.standalone || (prevOverride !== curOverride && !(burstOnlyAttachments && curOverride))) {
        flushBurst(chatId)
        return deliver(chatId, [item])
      }
      st.burst.items.push(item)
      clearBurstTimer(st)
      // 发完附件后紧跟纯文字说明，直接合并发射不再等窗
      const elapsed = Date.now() - st.burst.firstAt
      if ((!item.hasAttachment && item.text) || curOverride || elapsed >= maxBurstMs) {
        return flushBurst(chatId)
      }
      const delay = Math.max(50, Math.min(burstWaitMs, maxBurstMs - elapsed))
      st.burst.timer = setTimeout(() => flushBurst(chatId), delay)
      st.burst.timer.unref?.()
      return { status: 'buffering' }
    }

    if (st.running) {
      if (shouldSteerItem(chatId, item)) {
        if (item.hasAttachment && burstWaitMs > 0) {
          st.burst = {
            items: [item],
            firstAt: Date.now(),
            timer: setTimeout(() => flushBurst(chatId), burstWaitMs),
          }
          st.burst.timer.unref?.()
          return { status: 'buffering' }
        }
        return deliver(chatId, [item])
      }
      st.queue.push(item)
      onQueued(chatId, st.queue.length, item)
      return { status: 'queued', size: st.queue.length }
    }

    if (item.hasAttachment && !item.override && burstWaitMs > 0) {
      st.burst = {
        items: [item],
        firstAt: Date.now(),
        timer: setTimeout(() => flushBurst(chatId), burstWaitMs),
      }
      st.burst.timer.unref?.()
      return { status: 'buffering' }
    }

    dispatch(chatId, mergeItems([item]))
    return { status: 'dispatched' }
  }

  function cancel(chatId) {
    const st = chats.get(chatId)
    if (!st) return 0
    let dropped = 0
    if (st.burst) {
      clearBurstTimer(st)
      dropped += st.burst.items.length
      st.burst = null
    }
    dropped += st.queue.length
    st.queue.length = 0
    return dropped
  }

  function isBusy(chatId) {
    return Boolean(chats.get(chatId)?.running)
  }

  function pendingCount(chatId) {
    const st = chats.get(chatId)
    if (!st) return 0
    return (st.burst?.items?.length || 0) + st.queue.length
  }

  return { enqueue, cancel, isBusy, pendingCount }
}
