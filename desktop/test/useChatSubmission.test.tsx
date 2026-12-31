// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useChatSubmission } from '../src/renderer/lib/useChatSubmission'

describe('useChatSubmission', () => {
  afterEach(() => cleanup())

  it('重渲染后提交读取最新输入，而不是首次渲染的空闭包', async () => {
    const submitTurn = vi.fn(async () => ({ turnId: 'turn-1', status: 'running' }))
    ;(window as any).wraith = { submitTurn }
    const dispatch = vi.fn()

    const { result, rerender } = renderHook(
      ({ value }) => useChatSubmission({
        getInputValue: () => value,
        getAttachments: () => [],
        getTurn: () => 'idle',
        getModel: () => 'mock-model',
        getPendingMode: () => 'react',
        setInputValue: vi.fn(),
        setAttachments: vi.fn(),
        setSubmitError: vi.fn(),
        setPendingMode: vi.fn(),
        dispatch,
      }),
      { initialProps: { value: '' } },
    )

    rerender({ value: 'hi' })
    await act(async () => { await result.current.handleSubmit() })

    expect(submitTurn).toHaveBeenCalledWith('hi', undefined, 'react')
    expect(dispatch).toHaveBeenCalledWith({ type: 'addUserItem', text: 'hi', attachments: undefined })
  })
})
