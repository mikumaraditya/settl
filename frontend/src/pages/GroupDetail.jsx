import { useState, useEffect, useRef, useCallback } from 'react'
import { Link, useParams, useNavigate, useSearchParams } from 'react-router-dom'
import axios from '../api/axios'
import Navbar from '../components/Navbar'
import GroupLedger from '../components/GroupLedger'
import GroupActionDialog from '../components/GroupActionDialog'
import { Skeleton, SkeletonRows } from '../components/LoadingSkeleton'
import ExpenseFormDialog from '../components/ExpenseFormDialog'
import { allocatePercentageShares } from '../utils/expenseSplit'
import { useAuth } from '../context/AuthContext'
import { createAuthenticatedSocket } from '../api/socket'
import { useNotifications } from '../context/NotificationContext'
import { profileLink } from '../utils/profileFlow'

const emptyExpenseForm = { description: '', amount: '', category: 'food', splitType: 'equal' }

function readExpenseDraft(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key))
  } catch {
    return null
  }
}

function writeExpenseDraft(key, draft) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft))
    else sessionStorage.removeItem(key)
  } catch {
    // Keep the current draft usable when browser storage is unavailable.
  }
}

export default function GroupDetail() {
  const { id } = useParams()
  const { user } = useAuth()
  return <GroupDetailPage key={`${user._id}:${id}`} id={id} />
}

function GroupDetailPage({ id }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const { user } = useAuth()
  const { joinGroup } = useNotifications()
  const groupSocket = useRef(null)
  const navigate = useNavigate()

  // ── Core state ──────────────────────────────────────────────────────────────
  const [group, setGroup]     = useState(null)
  const [groupLoadError, setGroupLoadError] = useState('')
  const [expenseLoadError, setExpenseLoadError] = useState('')
  const [expensePageError, setExpensePageError] = useState('')
  const [expenses, setExpenses] = useState([])
  const [loading, setLoading]   = useState(true)

  // ── Pagination state ─────────────────────────────────────────────────────────
  const [currentPage, setCurrentPage]       = useState(1)
  const [hasMore, setHasMore]               = useState(false)
  const [loadingMore, setLoadingMore]       = useState(false)

  // ── Modals / forms ────────────────────────────────────────────────────────────
  const expenseDraftKey = `settl:expense-draft:${user._id}:${id}`
  const [restoredExpense] = useState(() => readExpenseDraft(expenseDraftKey))
  const [pendingExpense, setPendingExpense] = useState(restoredExpense?.pending ?? null)
  const [showAddExpense, setShowAddExpense]   = useState(restoredExpense?.open === true)
  const [editingExpense, setEditingExpense] = useState(null)
  const [expenseMemberIds, setExpenseMemberIds] = useState(restoredExpense?.memberIds || [])
  const [showAddMember, setShowAddMember]     = useState(false)
  const [showDeleteGroup, setShowDeleteGroup] = useState(false)
  const [showLeaveGroup, setShowLeaveGroup]   = useState(false)
  const [memberToRemove, setMemberToRemove] = useState(null)
  const [expenseToDelete, setExpenseToDelete] = useState(null)
  const [deletingExpense, setDeletingExpense] = useState(false)
  const [deleteExpenseError, setDeleteExpenseError] = useState('')
  const [expenseError, setExpenseError] = useState('')
  const [memberEmail, setMemberEmail]         = useState('')
  const [expenseForm, setExpenseForm]         = useState(restoredExpense?.form || emptyExpenseForm)
  const [splitPercentages, setSplitPercentages] = useState(restoredExpense?.percentages || {})
  const [exactAmounts, setExactAmounts] = useState(restoredExpense?.exactAmounts || {})

  useEffect(() => {
    if (!showAddExpense || editingExpense) return
    writeExpenseDraft(expenseDraftKey, {
      open: true, pending: pendingExpense, form: expenseForm, memberIds: expenseMemberIds,
      percentages: splitPercentages, exactAmounts,
    })
  }, [expenseDraftKey, showAddExpense, editingExpense, pendingExpense, expenseForm, expenseMemberIds, splitPercentages, exactAmounts])

  const handleExactAmountChange = (userId, value) => {
    setExactAmounts(prev => {
      const next = { ...prev, [userId]: value }
      
      if (expenseMemberIds.length > 0) {
        const lastMemberId = expenseMemberIds[expenseMemberIds.length - 1]
        
        if (userId !== lastMemberId) {
          const totalAmount = parseFloat(expenseForm.amount) || 0
          if (totalAmount > 0) {
            let sumOthers = 0
            expenseMemberIds.slice(0, -1).forEach(mId => {
              const val = mId === userId ? parseFloat(value) : parseFloat(prev[mId])
              sumOthers += val || 0
            })
            const remaining = totalAmount - sumOthers
            next[lastMemberId] = remaining >= 0 ? remaining.toFixed(2) : '0.00'
          } else {
            next[lastMemberId] = ''
          }
        }
      }
      return next
    })
  }

  useEffect(() => {
    if ((!editingExpense && pendingExpense) || expenseForm.splitType !== 'exact' || expenseMemberIds.length === 0) return

    const totalAmount = parseFloat(expenseForm.amount) || 0
    const lastMemberId = expenseMemberIds[expenseMemberIds.length - 1]

    if (totalAmount <= 0) {
      const timer = setTimeout(() => {
        setExactAmounts(prev => {
          if (prev[lastMemberId] === '') return prev
          return { ...prev, [lastMemberId]: '' }
        })
      }, 0)
      return () => clearTimeout(timer)
    }

    const timer = setTimeout(() => {
      setExactAmounts(prev => {
        let sumOthers = 0
        expenseMemberIds.slice(0, -1).forEach(memberId => {
          sumOthers += parseFloat(prev[memberId]) || 0
        })
        const remaining = totalAmount - sumOthers
        const autoFilledVal = remaining >= 0 ? remaining.toFixed(2) : '0.00'

        if (prev[lastMemberId] === autoFilledVal) return prev
        return { ...prev, [lastMemberId]: autoFilledVal }
      })
    }, 0)
    return () => clearTimeout(timer)
  }, [editingExpense, pendingExpense, expenseForm.amount, expenseForm.splitType, expenseMemberIds])

  const openAddExpenseModal = useCallback(() => {
    setExpenseError('')
    const saved = readExpenseDraft(expenseDraftKey)
    if (saved) {
      setExpenseForm(saved.form)
      setExpenseMemberIds(saved.memberIds)
      setSplitPercentages(saved.percentages)
      setExactAmounts(saved.exactAmounts)
      setPendingExpense(saved.pending)
    } else if (group?.members?.length > 0) {
      const verifiedMembers = group.members.filter(member => member.user &&
        (member.user._id === user._id || member.user.isEmailVerified !== false))
      const equalShare = 100 / verifiedMembers.length;
      const initial = {};
      const initialExact = {};
      verifiedMembers.forEach(m => {
        initial[m.user?._id] = equalShare;
        initialExact[m.user?._id] = '';
      });
      setSplitPercentages(initial);
      setExactAmounts(initialExact);
      setExpenseMemberIds(verifiedMembers.map(member => member.user._id));
      setPendingExpense(null)
      setExpenseForm(emptyExpenseForm)
    }
    setEditingExpense(null);
    setShowAddExpense(true);
  }, [expenseDraftKey, group, user._id]);

  const openEditExpenseModal = (expense) => {
    const participantIds = expense.splits
      .map(split => split.user?._id || split.user)
      .filter(Boolean)
      .map(String)
    if (!participantIds.length) {
      setExpenseError('The original split participants could not be loaded. Refresh this group and try again.')
      return
    }
    const hasStoredPercentages = expense.splitType === 'percentage' &&
      expense.splits.every(split => Number.isFinite(Number(split.percentage)) && Number(split.percentage) > 0) &&
      Math.abs(expense.splits.reduce((sum, split) => sum + Number(split.percentage), 0) - 100) <= 0.000001
    const splitType = expense.splitType === 'percentage' && !hasStoredPercentages
      ? 'exact'
      : (expense.splitType || 'equal')
    const percentages = {}
    const exact = {}
    expense.splits.forEach(split => {
      const memberId = String(split.user?._id || split.user)
      percentages[memberId] = hasStoredPercentages
        ? Number(split.percentage)
        : (Number(split.amount) / Number(expense.amount)) * 100
      exact[memberId] = Number(split.amount).toFixed(2)
    })
    setEditingExpense(expense)
    setExpenseError('')
    setExpenseForm({
      description: expense.description || '',
      amount: String(expense.amount || ''),
      category: expense.category || 'other',
      splitType,
    })
    setExpenseMemberIds(participantIds)
    setSplitPercentages(percentages)
    setExactAmounts(exact)
    setShowAddExpense(true)
  }

  // Home can deep-link into the existing add-expense flow without duplicating the form.
  useEffect(() => {
    if (!group || searchParams.get('action') !== 'add-expense') return undefined
    const timer = window.setTimeout(() => {
      openAddExpenseModal()
      const remainingParams = new URLSearchParams(searchParams)
      remainingParams.delete('action')
      setSearchParams(remainingParams, { replace: true })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [group, searchParams, setSearchParams, openAddExpenseModal])

  const handleSliderChange = (changedUserId, newValue) => {
    const memberIds = expenseMemberIds
    if (memberIds.length <= 1) {
      setSplitPercentages({ [changedUserId]: 100 })
      return
    }

    const minimumPercentage = 1
    const maximumPercentage = Math.max(minimumPercentage, 101 - memberIds.length)
    const selectedPercentage = Math.min(
      maximumPercentage,
      Math.max(minimumPercentage, Math.round(Number(newValue) || minimumPercentage)),
    )
    const otherIds = memberIds.filter(memberId => memberId !== changedUserId)
    const distributablePercentage = 100 - selectedPercentage - otherIds.length

    setSplitPercentages(prev => {
      const weights = otherIds.map(memberId => {
        const previousShare = Number(prev[memberId])
        return Number.isFinite(previousShare) ? Math.max(0, previousShare - minimumPercentage) : 0
      })
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
      const rawShares = otherIds.map((memberId, index) => (
        totalWeight > 0
          ? (weights[index] / totalWeight) * distributablePercentage
          : distributablePercentage / otherIds.length
      ))
      const wholeShares = rawShares.map(Math.floor)
      let remainingPoints = distributablePercentage - wholeShares.reduce((sum, share) => sum + share, 0)
      const remainderOrder = rawShares
        .map((share, index) => ({ index, remainder: share - wholeShares[index] }))
        .sort((a, b) => b.remainder - a.remainder || a.index - b.index)

      for (let index = 0; index < remainingPoints; index += 1) {
        wholeShares[remainderOrder[index].index] += 1
      }

      const next = { ...prev, [changedUserId]: selectedPercentage }
      otherIds.forEach((memberId, index) => {
        next[memberId] = minimumPercentage + wholeShares[index]
      })
      return next
    })
  };
  const [addingExpense, setAddingExpense]     = useState(false)
  const closeExpenseModal = () => {
    if (addingExpense) return
    if (!editingExpense) {
      writeExpenseDraft(expenseDraftKey, pendingExpense ? {
        open: false, pending: pendingExpense, form: expenseForm, memberIds: expenseMemberIds,
        percentages: splitPercentages, exactAmounts,
      } : null)
    }
    setShowAddExpense(false)
    setEditingExpense(null)
    setExpenseError('')
  }
  const addExpenseRequestInFlightRef = useRef(false)
  const deleteExpenseRequestInFlightRef = useRef(false)
  const deleteGroupRequestInFlightRef = useRef(false)
  const groupDeletedRef = useRef(false)
  const addMemberRequestInFlightRef = useRef(false)
  const removeMemberRequestInFlightRef = useRef(false)
  const leaveGroupRequestInFlightRef = useRef(false)
  const [addingMember, setAddingMember]       = useState(false)
  const [deletingGroup, setDeletingGroup]     = useState(false)
  const [deleteError, setDeleteError]         = useState('')
  const [deletionRecovery, setDeletionRecovery] = useState(null)
  const [leavingGroup, setLeavingGroup]       = useState(false)
  const [leaveError, setLeaveError]           = useState('')
  const [removingMemberId, setRemovingMemberId] = useState(null)
  const [removeError, setRemoveError]         = useState('')
  const [addMemberError, setAddMemberError]   = useState('')
  const [ownershipTarget, setOwnershipTarget] = useState(null)
  const [transferringOwnership, setTransferringOwnership] = useState(false)
  const [ownershipError, setOwnershipError] = useState('')

  const [transactions, setTransactions] = useState([])
  const [pendingPayments, setPendingPayments] = useState([])
  const [now, setNow] = useState(() => Date.now())
  const [loadingSettlements, setLoadingSettlements] = useState(true)
  const [settlementLoadError, setSettlementLoadError] = useState('')
  const balanceRequestRef = useRef(0)

  // ── Data fetching ─────────────────────────────────────────────────────────────
  const fetchData = async () => {
    if (groupDeletedRef.current) return
    setLoading(true)
    setGroupLoadError('')
    try {
      const [groupResult, expenseResult] = await Promise.allSettled([
        axios.get(`/groups/${id}`),
        axios.get(`/expenses/group/${id}?months=3&page=1`)
      ])

      if (groupResult.status === 'fulfilled') {
        setDeletionRecovery(null)
        setGroup(groupResult.value.data)
        setGroupLoadError('')
      } else {
        const error = groupResult.reason
        if (error.response?.data?.code === 'GROUP_DELETION_PENDING') {
          setDeletionRecovery(error.response.data.name)
          setGroup(null)
        } else if ([403, 404].includes(error.response?.status)) {
          setDeletionRecovery(null)
        }
        if ([403, 404].includes(error.response?.status)) setGroup(null)
        setGroupLoadError(error.response?.data?.message || 'Group details could not be refreshed. Please try again.')
      }

      if (expenseResult.status === 'fulfilled') {
        const data = expenseResult.value.data || {}
        setExpenses(Array.isArray(data.expenses) ? data.expenses : [])
        setHasMore(Boolean(data.hasMore))
        setCurrentPage(1)
        setExpenseLoadError('')
        setExpensePageError('')
      } else {
        const error = expenseResult.reason
        setExpenseLoadError(error.response?.data?.message || 'Group expenses could not be loaded. Your group is still available; retry to load its expenses.')
      }
    } finally {
      setLoading(false)
    }
  }

  const fetchMoreExpenses = async () => {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    setExpensePageError('')
    const nextPage = currentPage + 1
    try {
      const { data } = await axios.get(`/expenses/group/${id}?months=3&page=${nextPage}`)
      const nextExpenses = Array.isArray(data?.expenses) ? data.expenses : []
      setExpenses(prev => {
        // Merge — avoid duplicates by _id
        const existingIds = new Set(prev.map(e => e._id))
        const newOnes = nextExpenses.filter(e => !existingIds.has(e._id))
        return [...prev, ...newOnes]
      })
      setHasMore(Boolean(data?.hasMore))
      setCurrentPage(nextPage)
    } catch (err) {
      setExpensePageError(err.response?.data?.message || 'Older expenses could not be loaded. Your existing expenses are still available; retry to continue.')
    } finally {
      setLoadingMore(false)
    }
  }

  const fetchSettlements = async () => {
    if (groupDeletedRef.current) return
    const request = ++balanceRequestRef.current
    setLoadingSettlements(true)
    setSettlementLoadError('')
    try {
      const { data } = await axios.get(`/settlements/simplify/${id}`)
      if (request !== balanceRequestRef.current) return
      setTransactions(Array.isArray(data.transactions) ? data.transactions : [])
      setPendingPayments([...(data.pendingRequests || []), ...(data.expiredAttempts || [])])
    } catch (err) {
      if (request === balanceRequestRef.current) {
        setSettlementLoadError(err.response?.data?.message || 'Group balances could not be loaded.')
      }
    } finally {
      if (request === balanceRequestRef.current) setLoadingSettlements(false)
    }
  }

  const updateExpenseDraft = (field, value) => {
    setExpenseForm(previous => ({ ...previous, [field]: value }))
    setExpenseError('')
  }

  const updateExpenseParticipant = (memberId, checked) => {
    const nextIds = checked ? [...expenseMemberIds, memberId] : expenseMemberIds.filter(id => id !== memberId)
    if (!nextIds.length) return
    setExpenseMemberIds(nextIds)
    const percentage = 100 / nextIds.length
    setSplitPercentages(previous => ({
      ...previous,
      ...Object.fromEntries(nextIds.map(id => [id, percentage])),
    }))
    if (checked) setExactAmounts(previous => ({ ...previous, [memberId]: '' }))
    setExpenseError('')
  }

  const getExpensePayload = () => {
    const description = expenseForm.description.trim()
    const parsedAmount = Number(expenseForm.amount)
    const totalPaise = Math.round(parsedAmount * 100)

    if (!description) {
      setExpenseError('Expense description is required')
      return
    }
    if (!Number.isFinite(parsedAmount) || !Number.isSafeInteger(totalPaise) || totalPaise <= 0 || Math.abs(parsedAmount * 100 - totalPaise) > 0.000001) {
      setExpenseError('Enter an amount greater than ₹0.00 with up to two decimal places.')
      return
    }

    const memberIds = expenseMemberIds
    const availableMemberIds = new Set(group?.members
      ?.filter(member => member.user?._id === user._id || member.user?.isEmailVerified !== false)
      .map(member => member.user?._id).filter(Boolean) || [])
    if (!memberIds.length || memberIds.some(memberId => !memberId || !availableMemberIds.has(memberId))) {
      setExpenseError('Select current members with verified email addresses.')
      return
    }

    if (expenseForm.splitType === 'percentage') {
      const percentages = memberIds.map(memberId => Number(splitPercentages[memberId]))
      const percentageTotal = percentages.reduce((sum, value) => sum + value, 0)
      if (
        percentages.some(value => !Number.isFinite(value) || value <= 0 || value > 100) ||
        Math.abs(percentageTotal - 100) > 0.000001
      ) {
        setExpenseError('Give every member a positive percentage. All percentages must add up to 100%.')
        return
      }

      const allocations = allocatePercentageShares(totalPaise, percentages)
      if (allocations.some(paise => paise <= 0)) {
        setExpenseError('Each member must receive at least ₹0.01. Increase the expense amount or adjust the percentages.')
        return
      }
    }

    if (expenseForm.splitType === 'exact') {
      const exactSplits = memberIds.map(memberId => {
        const value = Number(exactAmounts[memberId])
        const paise = Math.round(value * 100)
        return {
          valid: Number.isFinite(value) &&
            Number.isSafeInteger(paise) &&
            paise > 0 &&
            Math.abs(value * 100 - paise) <= 0.000001,
          paise,
        }
      })
      if (exactSplits.some(split => !split.valid)) {
        setExpenseError('Enter a positive exact amount with up to two decimal places for every member.')
        return
      }
      if (exactSplits.reduce((sum, split) => sum + split.paise, 0) !== totalPaise) {
        setExpenseError('Exact split amounts must add up to the expense total.')
        return
      }
    }

    const payload = { ...expenseForm, description, amount: totalPaise / 100, groupId: id, members: memberIds }
    if (expenseForm.splitType === 'percentage') {
      payload.splits = memberIds.map(userId => ({
        user: userId,
        percentage: Number(splitPercentages[userId]),
      }))
    } else if (expenseForm.splitType === 'exact') {
      payload.splits = memberIds.map(userId => ({
        user: userId,
        amount: Number(exactAmounts[userId]),
      }))
    }
    return payload
  }

  const handleAddExpense = async (e) => {
    e.preventDefault()
    if (addExpenseRequestInFlightRef.current) return
    const retry = editingExpense ? null : pendingExpense
    const payload = retry?.payload || getExpensePayload()
    if (!payload) return
    addExpenseRequestInFlightRef.current = true
    setAddingExpense(true)
    setExpenseError('')
    const draft = { open: true, form: expenseForm, memberIds: expenseMemberIds, percentages: splitPercentages, exactAmounts }
    try {
      let savedExpense
      if (editingExpense) {
        const { data } = await axios.put(`/expenses/${editingExpense._id}`, payload)
        savedExpense = data
      } else {
        const submission = retry || {
          key: crypto.randomUUID?.() || `expense-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          payload,
        }
        // Persist the exact request before any bytes are sent.
        writeExpenseDraft(expenseDraftKey, { ...draft, pending: submission })
        setPendingExpense(submission)
        const { data } = await axios.post('/expenses', payload, {
          headers: { 'Idempotency-Key': submission.key },
          timeout: 15000,
        })
        writeExpenseDraft(expenseDraftKey, null)
        setPendingExpense(null)
        savedExpense = data
      }
      setNow(Date.now())
      setExpenses(prev => prev.some(item => item._id === savedExpense._id)
        ? prev.map(item => item._id === savedExpense._id ? savedExpense : item)
        : [savedExpense, ...prev])
      setExpenseForm(emptyExpenseForm)
      setEditingExpense(null)
      setShowAddExpense(false)
      setExpenseError('')
      await fetchSettlements()
    } catch (err) {
      const status = err.response?.status
      if (!editingExpense && [400, 422].includes(status)) {
        writeExpenseDraft(expenseDraftKey, { ...draft, pending: null })
        setPendingExpense(null)
      }
      setExpenseError(err.response?.data?.message || 'We could not save this expense. Check your connection and try again.')
    } finally {
      addExpenseRequestInFlightRef.current = false
      setAddingExpense(false)
    }
  }

  const handleAddMember = async (e) => {
    e.preventDefault()
    if (addMemberRequestInFlightRef.current) return
    const email = memberEmail.trim()
    if (!email) {
      setAddMemberError('Enter the email address of the person to add.')
      return
    }
    addMemberRequestInFlightRef.current = true
    setAddingMember(true)
    setAddMemberError('')
    try {
      const { data } = await axios.post(`/groups/${id}/members`, { email })
      setGroup(data)
      setMemberEmail('')
      setShowAddMember(false)
    } catch (err) {
      setAddMemberError(err.response?.data?.message || 'We could not add this member. Check the email and try again.')
    } finally {
      addMemberRequestInFlightRef.current = false
      setAddingMember(false)
    }
  }

  const getTimeStatus = (createdAt) => {
    const TWO_HOURS_MS = 2 * 60 * 60 * 1000
    const ageMs = now - new Date(createdAt).getTime()
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= TWO_HOURS_MS) return { canDelete: false, label: 'Window expired' }
    const remaining = TWO_HOURS_MS - ageMs
    const mins = Math.floor(remaining / 60000)
    const hrs  = Math.floor(mins / 60)
    const remMins = mins % 60
    const label = hrs > 0 ? `${hrs}h ${remMins}m left` : `${mins}m left`
    return { canDelete: true, label }
  }

  const handleDeleteExpense = async () => {
    if (!expenseToDelete || deleteExpenseRequestInFlightRef.current) return
    deleteExpenseRequestInFlightRef.current = true
    setDeletingExpense(true)
    setDeleteExpenseError('')
    try {
      await axios.delete(`/expenses/${expenseToDelete._id}`)
      const deletedId = expenseToDelete._id
      setExpenses(prev => prev.filter(item => item._id !== deletedId))
      setExpenseToDelete(null)
      setDeleteExpenseError('')
      await fetchSettlements()
    } catch (err) {
      setDeleteExpenseError(err.response?.data?.message || 'We could not delete this expense. Refresh the group and try again.')
    } finally {
      deleteExpenseRequestInFlightRef.current = false
      setDeletingExpense(false)
    }
  }

  const handleDeleteGroup = async () => {
    if (deleteGroupRequestInFlightRef.current) return
    deleteGroupRequestInFlightRef.current = true
    setDeletingGroup(true)
    setDeleteError('')
    try {
      await axios.delete(`/groups/${id}`, { params: deletionRecovery ? { resume: 1 } : undefined })
      groupDeletedRef.current = true
      navigate('/groups', { replace: true })
    } catch (err) {
      setDeleteError(err.response?.data?.message || 'We could not delete this group. Refresh and try again.')
      if (err.response?.data?.code === 'GROUP_DELETION_PENDING') {
        setDeletionRecovery(previous => previous || group?.name || 'this group')
        setShowDeleteGroup(false)
        setGroup(null)
      } else if (deletionRecovery && err.response?.status === 404) {
        groupDeletedRef.current = true
        navigate('/groups', { replace: true })
      } else if (deletionRecovery && err.response?.data?.code === 'DELETION_NOT_PENDING') {
        await fetchData()
      }
    } finally {
      deleteGroupRequestInFlightRef.current = false
      setDeletingGroup(false)
    }
  }

  const handleRemoveMember = async () => {
    if (!memberToRemove || removeMemberRequestInFlightRef.current) return
    const memberId = memberToRemove.user?._id
    if (!memberId) {
      setRemoveError('This member could not be identified. Refresh the group and try again.')
      return
    }

    removeMemberRequestInFlightRef.current = true
    setRemovingMemberId(memberId)
    setRemoveError('')
    try {
      const { data } = await axios.delete(`/groups/${id}/members/${memberId}`, {
        params: memberToRemove.pending ? { pending: 1 } : undefined,
      })
      setGroup(previous => ({ ...data, pendingInvitations: data.pendingInvitations ?? previous?.pendingInvitations }))
      setMemberToRemove(null)
    } catch (err) {
      setRemoveError(err.response?.data?.message || 'We could not remove this member. Refresh the group and try again.')
    } finally {
      removeMemberRequestInFlightRef.current = false
      setRemovingMemberId(null)
    }
  }

  const handleOwnershipTransfer = async event => {
    event.preventDefault()
    if (!ownershipTarget || transferringOwnership) return
    setTransferringOwnership(true)
    setOwnershipError('')
    try {
      const { data } = await axios.patch(`/groups/${id}/ownership`, { memberId: ownershipTarget })
      setGroup(previous => ({ ...data, pendingInvitations: data.pendingInvitations ?? previous?.pendingInvitations }))
      setOwnershipTarget(null)
    } catch (err) {
      setOwnershipError(err.response?.data?.message || 'Could not transfer ownership. Please try again.')
    } finally {
      setTransferringOwnership(false)
    }
  }

  const handleLeaveGroup = async () => {
    if (leaveGroupRequestInFlightRef.current) return
    leaveGroupRequestInFlightRef.current = true
    setLeavingGroup(true)
    setLeaveError('')
    try {
      await axios.delete(`/groups/${id}/members/${user._id}`)
      navigate('/groups', { replace: true })
    } catch (err) {
      setLeaveError(err.response?.data?.message || 'You could not leave this group. Please try again.')
    } finally {
      leaveGroupRequestInFlightRef.current = false
      setLeavingGroup(false)
    }
  }

  useEffect(() => {
    const refresh = () => {
      if (groupDeletedRef.current) return
      void fetchData()
      void fetchSettlements()
    }
    const timer = window.setTimeout(refresh, 0)
    if (!user.isEmailVerified) return () => window.clearTimeout(timer)
    const socket = createAuthenticatedSocket()
    groupSocket.current = socket
    let hasConnected = false
    socket.on('connect', () => {
      socket.emit('join_group', id)
      if (hasConnected) refresh()
      hasConnected = true
    })

    socket.on('expense_added', (expense) => {
      setNow(Date.now())
      setExpenses(prev => prev.some(item => item._id === expense._id)
        ? prev.map(item => item._id === expense._id ? expense : item)
        : [expense, ...prev])
      void fetchSettlements()
    })
    socket.on('expense_deleted', ({ expenseId }) => {
      setExpenses(prev => prev.filter(expense => expense._id !== expenseId))
      void fetchSettlements()
    })
    socket.on('expense_updated', (updatedExpense) => {
      setNow(Date.now())
      setExpenses(prev => prev.map(expense =>
        expense._id === updatedExpense._id ? updatedExpense : expense
      ))
      void fetchSettlements()
    })
    for (const event of ['settlement_done', 'settlement_undone', 'settlement_requested']) {
      socket.on(event, fetchSettlements)
    }
    socket.on('group_members_updated', ({ groupId, removedUserId }) => {
      if (String(groupId) !== id) return
      if (removedUserId === user._id) navigate('/groups', { replace: true })
      else refresh()
    })
    socket.on('group_deletion_started', ({ groupId }) => {
      if (String(groupId) !== id || deleteGroupRequestInFlightRef.current || groupDeletedRef.current) return
      refresh()
    })
    socket.on('group_deleted', () => {
      groupDeletedRef.current = true
      navigate('/groups')
    })
    socket.connect()
    joinGroup(id)
    return () => {
      window.clearTimeout(timer)
      socket.disconnect()
      groupSocket.current = null
    }
    // The keyed page remounts when the group id changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, user.isEmailVerified])

  const currentUserId = user._id
  const members = group?.members || []
  const pendingInvitations = group?.pendingInvitations || []
  const isAdmin = members.some(member => member.user?._id === currentUserId && member.role === 'admin')
  const ownerId = group?.owner ?? group?.createdBy
  const isOwner = ownerId === currentUserId
  const eligibleMembers = members.filter(member => member.user?._id && member.user._id !== currentUserId)
  const myPendingPayments = pendingPayments.filter(payment =>
    payment.from?._id === currentUserId || payment.to?._id === currentUserId
  )
  const renderExpenseActions = (expense, { iPaid }) => {
    if (!iPaid || !getTimeStatus(expense.createdAt).canDelete) return null
    return (
      <div className="ledger-expense-actions">
        <button type="button" className="ledger-small-button" onClick={() => openEditExpenseModal(expense)}>Edit expense</button>
        <button type="button" className="ledger-small-button" onClick={() => {
          setNow(Date.now())
          setDeleteExpenseError('')
          setExpenseToDelete(expense)
        }}>Delete expense</button>
      </div>
    )
  }

  if (loading && !group && !deletionRecovery) return (
    <div className="app-page group-detail-page min-h-screen flex flex-col md:pl-64 pb-20 md:pb-0 pt-14 md:pt-0">
      <Navbar />
      <main className="app-main group-detail-main">
        <div className="group-ledger group-ledger-detail" role="status">
          <span className="sr-only">Loading group…</span>
          <div className="ledger-header loading-on-accent" aria-hidden="true">
            <div className="loading-lines">
              <Skeleton className="loading-title" />
              <Skeleton className="loading-line loading-short" />
            </div>
          </div>
          <div className="ledger-grid" aria-hidden="true">
            <div className="ledger-panel ledger-group-summary"><SkeletonRows count={1} /></div>
            <div className="ledger-panel ledger-workspace"><SkeletonRows /></div>
            <div className="ledger-panel ledger-group-side"><SkeletonRows count={1} /></div>
          </div>
        </div>
      </main>
    </div>
  )

  if (!group) {
    return (
      <div className="app-page min-h-screen flex flex-col md:pl-64 pb-20 md:pb-0 pt-14 md:pt-0">
        <Navbar />
        <main className="app-main flex-1 flex items-center justify-center">
          <section className="app-card w-full max-w-md p-7 text-center" role="alert">
            <span className="material-symbols-outlined app-muted text-3xl" aria-hidden="true">groups</span>
            <h1 className="text-lg font-bold mt-3">{deletionRecovery ? 'Deletion pending' : 'Group unavailable'}</h1>
            <p className="text-sm app-muted mt-2">{deletionRecovery
              ? <>Resume deletion to finish removing <strong>{deletionRecovery}</strong> and its remaining data.</>
              : groupLoadError || 'This group could not be found or you no longer have access to it.'}</p>
            {deletionRecovery && deleteError && <p className="group-action-error mt-3">{deleteError}</p>}
            <div className="flex justify-center gap-2 mt-5">
              {deletionRecovery
                ? <button type="button" onClick={handleDeleteGroup} disabled={deletingGroup}
                    className="app-button-primary">{deletingGroup ? 'Resuming…' : 'Resume deletion'}</button>
                : <button type="button" onClick={fetchData} className="app-button-primary">Try again</button>}
              <button type="button" onClick={() => navigate('/groups')} className="app-button-secondary">All groups</button>
            </div>
          </section>
        </main>
      </div>
    )
  }

  // ─────────────────────────────────────────────────────────────────────────────
  return (
    <div className="app-page group-detail-page min-h-screen flex flex-col md:pl-64 pb-20 md:pb-0 pt-14 md:pt-0">
      <Navbar />

      <main className="app-main group-detail-main flex flex-col gap-6">

        {groupLoadError && (
          <div role="alert" className="app-card p-4 text-sm text-[var(--error)] flex flex-wrap items-center justify-between gap-3">
            <span>{groupLoadError}</span>
            <button type="button" onClick={fetchData} disabled={loading} className="shrink-0 font-bold underline disabled:opacity-50">Retry</button>
          </div>
        )}
        <GroupLedger
          group={group}
          groupSocket={groupSocket}
          userId={currentUserId}
          emailVerified={user.isEmailVerified}
          onAddExpense={openAddExpenseModal}
          balances={{
            payments: transactions,
            pendingPayments: myPendingPayments,
            loading: loadingSettlements,
            error: settlementLoadError,
            onRetry: fetchSettlements,
          }}
          history={{
            expenses,
            loading,
            error: expenseLoadError,
            pageError: expensePageError,
            hasMore,
            loadingMore,
            onMore: fetchMoreExpenses,
            onRetry: fetchData,
            renderActions: renderExpenseActions,
          }}
        >
          {expenseError && !showAddExpense && <p className="ledger-notice" role="alert">{expenseError}</p>}
          <details className="ledger-panel ledger-members">
            <summary className="ledger-members-trigger">
              <span className="ledger-members-label">
                <span className="ledger-tile ledger-green"><span className="material-symbols-outlined ledger-icon" aria-hidden="true">groups</span></span>
                Members
              </span>
              <span className="ledger-chevron material-symbols-outlined" aria-hidden="true">expand_more</span>
            </summary>
            <ul className="ledger-list">
              {members.map(member => {
                const memberId = member.user?._id
                const isSelf = memberId === currentUserId
                return (
                  <li key={memberId || member._id} className="ledger-member">
                    <div className="ledger-member-name">
                      <strong>{isSelf ? member.user.name + ' (you)' : member.user?.name || 'Former member'}</strong>
                      <span className="ledger-muted">{memberId === ownerId ? 'Owner' : member.role === 'admin' ? 'Admin' : 'Member'}</span>
                    </div>
                    {isAdmin && !isSelf && memberId && (
                      <button type="button" className="ledger-small-button ledger-member-destructive" disabled={removingMemberId === memberId}
                        aria-label={'Remove ' + member.user.name} onClick={() => { setRemoveError(''); setMemberToRemove(member) }}>
                        Remove
                      </button>
                    )}
                  </li>
                )
              })}
              {isAdmin && pendingInvitations.map(({ user: invitee }) => invitee && (
                <li key={invitee._id} className="ledger-member">
                  <div className="ledger-member-name">
                    <strong>{invitee.email}</strong>
                    <span className="ledger-muted">Pending email verification</span>
                  </div>
                  <button type="button" className="ledger-small-button" disabled={removingMemberId === invitee._id}
                    onClick={() => { setRemoveError(''); setMemberToRemove({ user: invitee, pending: true }) }}>
                    Cancel invitation
                  </button>
                </li>
              ))}
            </ul>
            <div className="ledger-members-actions">
              {isAdmin && (user.isEmailVerified
                ? <button type="button" className="ledger-small-button ledger-add-member" onClick={() => setShowAddMember(true)}>Add member</button>
                : <Link className="ledger-small-button" to={profileLink('verification', '/group/' + id)}>Verify email to invite members</Link>)}
              {user.isEmailVerified && <button type="button" className="ledger-small-button" onClick={() => { setLeaveError(''); setShowLeaveGroup(true) }}>Leave group</button>}
              {isOwner && isAdmin && eligibleMembers.length > 0 && (
                <button type="button" className="ledger-small-button" onClick={() => { setOwnershipError(''); setOwnershipTarget('') }}>Transfer ownership</button>
              )}
              {isOwner && (
                <button type="button" className="ledger-small-button ledger-member-destructive" onClick={() => { setDeleteError(''); setShowDeleteGroup(true) }}>Delete group</button>
              )}
            </div>
          </details>
        </GroupLedger>
      </main>

      {expenseToDelete && (() => {
        const { canDelete, label } = getTimeStatus(expenseToDelete.createdAt)
        return (
          <GroupActionDialog
            title="Delete expense?"
            icon="delete"
            destructive
            busy={deletingExpense}
            error={deleteExpenseError}
            onClose={() => { setExpenseToDelete(null); setDeleteExpenseError('') }}
            action={{ label: 'Delete expense', pendingLabel: 'Deleting…', onClick: handleDeleteExpense, disabled: !canDelete }}
          >
            <div className="group-action-expense">
              <strong>{expenseToDelete.description}</strong>
              <strong>₹{expenseToDelete.amount?.toLocaleString('en-IN')}</strong>
            </div>
            <p>Deleting this expense recalculates balances. If a payment or active schedule blocks deletion, add a correcting expense.</p>
            <p className="group-action-status">{canDelete ? `Time left to delete · ${label}` : 'The 2-hour deletion window has expired.'}</p>
          </GroupActionDialog>
        )
      })()}

      {showAddExpense && (
        <ExpenseFormDialog
          groupName={group.name}
          members={members}
          userId={currentUserId}
          draft={expenseForm}
          memberIds={expenseMemberIds}
          percentages={splitPercentages}
          exactAmounts={exactAmounts}
          isEditing={Boolean(editingExpense)}
          pendingSave={!editingExpense && Boolean(pendingExpense)}
          saving={addingExpense}
          error={expenseError}
          onDraftChange={updateExpenseDraft}
          onMemberChange={updateExpenseParticipant}
          onPercentageChange={(memberId, value) => {
            handleSliderChange(memberId, value)
            setExpenseError('')
          }}
          onExactChange={(memberId, value) => {
            handleExactAmountChange(memberId, value)
            setExpenseError('')
          }}
          onSubmit={handleAddExpense}
          onClose={closeExpenseModal}
        />
      )}

      {memberToRemove && (
        <GroupActionDialog
          title={memberToRemove.pending ? 'Cancel invitation?' : 'Remove member?'}
          icon="person_remove"
          destructive
          busy={Boolean(removingMemberId)}
          error={removeError}
          onClose={() => { setMemberToRemove(null); setRemoveError('') }}
          action={{
            label: memberToRemove.pending ? 'Cancel invitation' : 'Remove member',
            pendingLabel: memberToRemove.pending ? 'Cancelling…' : 'Removing…',
            onClick: handleRemoveMember,
          }}
        >
          {memberToRemove.pending ? (
            <p>Cancel the invitation for <strong>{memberToRemove.user.email}</strong> to join <strong>{group.name}</strong>?</p>
          ) : (
            <>
              <p>Remove <strong>{memberToRemove.user?.name || 'this member'}</strong> from <strong>{group.name}</strong>? Their past expenses and payments will stay in the group history.</p>
              <p>Their balance must be settled, with no pending payment requests or active schedules.</p>
            </>
          )}
        </GroupActionDialog>
      )}

      {showAddMember && (
        <GroupActionDialog
          title="Invite a member"
          icon="group_add"
          busy={addingMember}
          error={addMemberError}
          onClose={() => { setShowAddMember(false); setAddMemberError(''); setMemberEmail('') }}
          action={{ label: 'Invite', pendingLabel: 'Inviting…', onSubmit: handleAddMember }}
        >
          <label className="group-action-field" htmlFor="invite-member-email">
            Member’s email
            <input
              id="invite-member-email"
              type="email"
              autoComplete="off"
              placeholder="their@email.com"
              value={memberEmail}
              aria-invalid={Boolean(addMemberError)}
              disabled={addingMember}
              onChange={event => { setMemberEmail(event.target.value); setAddMemberError('') }}
              required
            />
          </label>
        </GroupActionDialog>
      )}

      {ownershipTarget !== null && (
        <GroupActionDialog
          title="Transfer group ownership"
          icon="manage_accounts"
          busy={transferringOwnership}
          error={ownershipError}
          onClose={() => setOwnershipTarget(null)}
          action={{ label: 'Transfer ownership', pendingLabel: 'Transferring…', onSubmit: handleOwnershipTransfer, disabled: !ownershipTarget }}
        >
          <p>The new owner can manage members and delete the group. You’ll stay in <strong>{group.name}</strong> as a member.</p>
          <label className="group-action-field" htmlFor="ownership-member">
            New owner
            <select id="ownership-member" value={ownershipTarget} required disabled={transferringOwnership}
              onChange={event => { setOwnershipTarget(event.target.value); setOwnershipError('') }}>
              <option value="">Choose a member</option>
              {eligibleMembers.map(({ user: member }) => <option key={member._id} value={member._id}>{member.name} ({member.email})</option>)}
            </select>
          </label>
        </GroupActionDialog>
      )}

      {showLeaveGroup && (
        <GroupActionDialog
          title="Leave group?"
          icon="logout"
          destructive
          busy={leavingGroup}
          error={leaveError}
          onClose={() => setShowLeaveGroup(false)}
          action={{ label: 'Leave group', pendingLabel: 'Leaving…', onClick: handleLeaveGroup }}
        >
          <p>You’ll leave <strong>{group.name}</strong>. Your balance must be settled, with no pending payment requests or active schedules.</p>
        </GroupActionDialog>
      )}

      {showDeleteGroup && (
        <GroupActionDialog
          title="Delete group?"
          icon="delete_forever"
          destructive
          busy={deletingGroup}
          error={deleteError}
          onClose={() => { setShowDeleteGroup(false); setDeleteError('') }}
          action={{ label: 'Delete group', pendingLabel: 'Deleting…', onClick: handleDeleteGroup }}
        >
          <p>This permanently deletes <strong>{group.name}</strong> and all its data.</p>
        </GroupActionDialog>
      )}
    </div>
  )
}
