import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, TextInput, Modal,
  StatusBar, StyleSheet, SafeAreaView, Alert, KeyboardAvoidingView,
  Platform, Animated
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LinearGradient } from 'expo-linear-gradient';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import * as Notifications from 'expo-notifications';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false
  })
});

const BG = '#10091D', CARD = '#1D1430', PURPLE = '#9B6BEE';
const LIGHT = '#F5F0FF', MUTED = '#A99ABF', GOLD = '#E5C17B';
const RED = '#FF718C', GREEN = '#5BE0B0';
const STORAGE_KEY = 'mywallet_data_v1';
const CATEGORIES = ['Еда', 'Транспорт', 'Покупки', 'Развлечения', 'Зарплата', 'Дом', 'Здоровье', 'Связь', 'Другое'];

const money = n => Number(n || 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₸';

const dateKey = value => {
  // ISO-строка операции уже содержит календарную дату. Не разбираем её
  // через UTC, чтобы Safari/iPhone не сдвигал день из-за часового пояса.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  const d = value instanceof Date ? value : new Date(value);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')
  ].join('-');
};

const monthKey = value => dateKey(value).slice(0, 7);

const parseDateKey = key => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
};

const formatDate = value =>
  new Date(value).toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });

const nextOccurrence = (key, interval) => {
  const d = parseDateKey(key);
  if (interval === 'daily') d.setDate(d.getDate() + 1);
  else if (interval === 'weekly') d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + 1);
  return dateKey(d);
};

const defaultAccounts = balance => [
  { id: 'cash', name: 'Наличные', type: 'cash', balance: 0 },
  { id: 'bank', name: 'Банковская карта', type: 'bank', balance: Number(balance || 0) },
  { id: 'savings-account', name: 'Накопительный счёт', type: 'savings', balance: 0 }
];

const normalizeData = parsed => {
  const transactions = Array.isArray(parsed.transactions) ? parsed.transactions : [];
  const goals = Array.isArray(parsed.goals) ? parsed.goals : [];

  const calculatedBalance = transactions.reduce((sum, t) =>
    sum +
    (t.type === 'income' ? Number(t.amount || 0) :
      t.type === 'expense' ? -Number(t.amount || 0) : 0), 0
  );

  const oldBalance =
    parsed.balance != null && Number.isFinite(Number(parsed.balance))
      ? Number(parsed.balance)
      : calculatedBalance;

  let accounts;

  if (Array.isArray(parsed.accounts) && parsed.accounts.length) {
    accounts = parsed.accounts.map(a => ({
      id: String(a.id),
      name: a.name || 'Мой счёт',
      type: a.type || 'custom',
      balance: Number(a.balance || 0)
    }));
  } else {
    accounts = defaultAccounts(oldBalance);
  }

  const mainAccountId = accounts[0]?.id || 'bank';

  const fixedTransactions = transactions.map(t => ({
    ...t,
    accountId: t.accountId || mainAccountId
  }));

  const recurring = Array.isArray(parsed.recurring)
    ? parsed.recurring.map(r => ({
        ...r,
        accountId: r.accountId || mainAccountId
      }))
    : [];

  const debts = Array.isArray(parsed.debts)
    ? parsed.debts.map(d => ({
        ...d,
        id: String(d.id || `debt_${Date.now()}_${Math.random()}`),
        person: String(d.person || 'Без имени'),
        title: String(d.title || 'Долг'),
        amount: Number(d.amount || 0),
        paid: Number(d.paid || 0),
        direction: d.direction === 'i_owe' ? 'i_owe' : 'owed_to_me',
        dueDate: d.dueDate || '',
        notificationIds: Array.isArray(d.notificationIds) ? d.notificationIds : []
      }))
    : [];

  return {
    transactions: fixedTransactions,
    goals,
    budget: Number(parsed.budget || 0),
    accounts,
    categoryBudgets:
      parsed.categoryBudgets && typeof parsed.categoryBudgets === 'object'
        ? parsed.categoryBudgets
        : {},
    recurring,
    debts,
    notificationsEnabled: Boolean(parsed.notificationsEnabled),
    profile: {
      name: String(parsed.profile?.name || ''),
      cardHolder: String(parsed.profile?.cardHolder || 'ABDUVALIEV RUZMAT'),
      cardLast4: String(parsed.profile?.cardLast4 || '4444').replace(/\D/g, '').slice(-4) || '4444'
    }
  };
};

async function requestNotificationPermission() {
  const current = await Notifications.getPermissionsAsync();

  if (current.granted || current.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL) {
    return true;
  }

  const requested = await Notifications.requestPermissionsAsync({
    ios: {
      allowAlert: true,
      allowBadge: false,
      allowSound: true
    }
  });

  return Boolean(requested.granted);
}

async function cancelDebtNotifications(debt) {
  const ids = debt?.notificationIds || [];

  for (const id of ids) {
    try {
      await Notifications.cancelScheduledNotificationAsync(id);
    } catch (e) {
      // Уведомление уже могло быть удалено системой.
    }
  }
}

async function scheduleDebtNotifications(debt) {
  if (!debt?.dueDate || Number(debt.amount || 0) <= Number(debt.paid || 0)) {
    return [];
  }

  const due = parseDateKey(debt.dueDate);
  const now = new Date();
  const remaining = Number(debt.amount || 0) - Number(debt.paid || 0);
  const who = debt.direction === 'owed_to_me'
    ? `${debt.person} должен тебе`
    : `Ты должен: ${debt.person}`;

  const reminders = [
    {
      date: new Date(due.getFullYear(), due.getMonth(), due.getDate() - 1, 9, 0, 0),
      title: 'Завтра срок возврата долга',
      body: `${who}. Остаток: ${money(remaining)}.`
    },
    {
      date: new Date(due.getFullYear(), due.getMonth(), due.getDate(), 9, 0, 0),
      title: 'Сегодня срок возврата долга',
      body: `${who}. Остаток: ${money(remaining)}.`
    }
  ];

  const ids = [];

  for (const reminder of reminders) {
    if (reminder.date > now) {
      try {
        const id = await Notifications.scheduleNotificationAsync({
          content: {
            title: reminder.title,
            body: reminder.body,
            data: { debtId: debt.id }
          },
          trigger: {
            type: Notifications.SchedulableTriggerInputTypes.DATE,
            date: reminder.date
          }
        });
        ids.push(id);
      } catch (e) {
        // Ошибка расписания не должна блокировать сохранение долга.
      }
    }
  }

  return ids;
}

function AnimatedMoney({ value, style }) {
  const anim = useRef(new Animated.Value(Number(value) || 0)).current;
  const [shown, setShown] = useState(Number(value) || 0);

  useEffect(() => {
    const id = anim.addListener(({ value: v }) => setShown(v));
    return () => anim.removeListener(id);
  }, [anim]);

  useEffect(() => {
    Animated.timing(anim, {
      toValue: Number(value) || 0,
      duration: 500,
      useNativeDriver: false
    }).start();
  }, [value, anim]);

  return <Text style={style}>{money(shown)}</Text>;
}

export default function App() {
  const [screen, setScreen] = useState('home');

  const [data, setData] = useState({
    transactions: [],
    goals: [],
    budget: 0,
    accounts: defaultAccounts(0),
    categoryBudgets: {},
    recurring: [],
    debts: [],
    notificationsEnabled: false
  });

  const [loaded, setLoaded] = useState(false);
  const [introDone, setIntroDone] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState('bank');

  const [modal, setModal] = useState('');
  const [amount, setAmount] = useState('');
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Другое');
  const [selectedGoal, setSelectedGoal] = useState(null);

  const [accountName, setAccountName] = useState('');
  const [accountType, setAccountType] = useState('custom');
  const [editingAccountId, setEditingAccountId] = useState(null);
  const [transferFrom, setTransferFrom] = useState('bank');
  const [transferTo, setTransferTo] = useState('cash');

  const [period, setPeriod] = useState('all');
  const [dateFrom, setDateFrom] = useState(null);
  const [dateTo, setDateTo] = useState(null);

  const [calendarVisible, setCalendarVisible] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(new Date());
  const [calendarStart, setCalendarStart] = useState(null);
  const [calendarEnd, setCalendarEnd] = useState(null);
  const [calendarStep, setCalendarStep] = useState('start');

  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');

  const [recurringType, setRecurringType] = useState('expense');
  const [recurringInterval, setRecurringInterval] = useState('monthly');
  const [budgetCategory, setBudgetCategory] = useState('Еда');
  const [recurringProcessed, setRecurringProcessed] = useState(false);

  // Состояния для долгов
  const [debtPerson, setDebtPerson] = useState('');
  const [debtDescription, setDebtDescription] = useState('');
  const [debtDirection, setDebtDirection] = useState('owed_to_me');
  const [debtDueDate, setDebtDueDate] = useState('');
  const [editingDebtId, setEditingDebtId] = useState(null);
  const [payingDebtId, setPayingDebtId] = useState(null);
  const [profileNameInput, setProfileNameInput] = useState('');
  const [cardHolderInput, setCardHolderInput] = useState('');
  const [cardLast4Input, setCardLast4Input] = useState('');
  const [editingTransactionId, setEditingTransactionId] = useState(null);
  const [editingGoalId, setEditingGoalId] = useState(null);

  const homeEntrance = useRef(new Animated.Value(0)).current;

  const accounts = data.accounts || [];
  const balance = accounts.reduce((s, a) => s + Number(a.balance || 0), 0);
  const savings = data.goals.reduce((s, g) => s + Number(g.saved || 0), 0);
  const available = balance - savings;

  const selectedAccount =
    accounts.find(a => a.id === selectedAccountId) || accounts[0];

  const income = data.transactions
    .filter(t => t.type === 'income')
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const expenses = data.transactions
    .filter(t => t.type === 'expense')
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const currentMonth = monthKey(new Date());

  const monthlyExpenses = data.transactions
    .filter(t => t.type === 'expense' && monthKey(t.date) === currentMonth)
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const budget = Number(data.budget || 0);
  const budgetProgress = budget > 0 ? monthlyExpenses / budget : 0;
  const budgetRemaining = budget - monthlyExpenses;

  const debts = data.debts || [];
  const owedToMe = debts
    .filter(d => d.direction === 'owed_to_me')
    .reduce((s, d) => s + Math.max(0, Number(d.amount || 0) - Number(d.paid || 0)), 0);
  const iOwe = debts
    .filter(d => d.direction === 'i_owe')
    .reduce((s, d) => s + Math.max(0, Number(d.amount || 0) - Number(d.paid || 0)), 0);
  const overdueDebts = debts.filter(d =>
    d.dueDate &&
    d.dueDate < dateKey(new Date()) &&
    Number(d.amount || 0) > Number(d.paid || 0)
  ).length;

  useEffect(() => {
    if (!loaded || !introDone) return;
    Animated.timing(homeEntrance, {
      toValue: 1,
      duration: 800,
      useNativeDriver: true
    }).start();
  }, [loaded, introDone, homeEntrance]);

  // Загрузка и миграция старых данных
  useEffect(() => {
    (async () => {
      try {
        const saved = await AsyncStorage.getItem(STORAGE_KEY);

        if (saved) {
          const parsed = JSON.parse(saved);
          const normalized = normalizeData(parsed);

          setData(normalized);

          const preferred = parsed.selectedAccountId;
          setSelectedAccountId(
            normalized.accounts.some(a => a.id === preferred)
              ? preferred
              : normalized.accounts[0]?.id || 'bank'
          );
        }
      } catch (e) {
        Alert.alert('Ошибка', 'Не удалось загрузить данные.');
      } finally {
        setLoaded(true);
      }
    })();
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setIntroDone(true), 1800);
    return () => clearTimeout(t);
  }, []);

  // Сохранение
  useEffect(() => {
    if (!loaded) return;

    AsyncStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...data, selectedAccountId })
    ).catch(() => Alert.alert('Ошибка', 'Не удалось сохранить данные.'));
  }, [data, loaded, selectedAccountId]);

  // Автоматические регулярные операции
  useEffect(() => {
    if (!loaded || recurringProcessed) return;

    setRecurringProcessed(true);
    const today = dateKey(new Date());

    setData(prev => {
      let nextAccounts = [...(prev.accounts || [])];
      const existing = new Set(prev.transactions.map(t => t.id));
      const created = [];

      const recurring = prev.recurring.map(item => {
        if (!item.active) return item;

        let nextDate = item.nextDate;
        let guard = 0;

        while (nextDate && nextDate <= today && guard < 120) {
          const id = `recurring_${item.id}_${nextDate}`;

          if (!existing.has(id)) {
            const value = Number(item.amount || 0);
            const accountId = item.accountId || nextAccounts[0]?.id;
            const account = nextAccounts.find(a => a.id === accountId);

            if (!account) break;

            const reserved = prev.goals.reduce(
              (s, g) => s + Number(g.saved || 0), 0
            );

            if (
              item.type === 'expense' &&
              (value > account.balance || value > (
                nextAccounts.reduce((s, a) => s + Number(a.balance || 0), 0) - reserved
              ))
            ) {
              break;
            }

            created.push({
              id,
              type: item.type,
              amount: value,
              title: item.title,
              category: item.category,
              accountId,
              date: new Date(nextDate + 'T12:00:00').toISOString(),
              recurringId: item.id
            });

            nextAccounts = nextAccounts.map(a =>
              a.id === accountId
                ? {
                    ...a,
                    balance: Number(a.balance || 0) +
                      (item.type === 'income' ? value : -value)
                  }
                : a
            );

            existing.add(id);
          }

          nextDate = nextOccurrence(nextDate, item.interval);
          guard++;
        }

        return { ...item, nextDate };
      });

      const changed =
        created.length ||
        recurring.some((r, i) => r.nextDate !== prev.recurring[i]?.nextDate);

      if (!changed) return prev;

      return {
        ...prev,
        accounts: nextAccounts,
        recurring,
        transactions: [...created.reverse(), ...prev.transactions]
      };
    });
  }, [loaded, recurringProcessed]);

  // Восстанавливаем расписание напоминаний после загрузки приложения.
  useEffect(() => {
    if (!loaded || !data.notificationsEnabled || !debts.length) return;

    let cancelled = false;

    (async () => {
      try {
        const permission = await Notifications.getPermissionsAsync();
        if (!permission.granted || cancelled) return;

        const pending = await Notifications.getAllScheduledNotificationsAsync();
        const scheduledDebtIds = new Set(
          pending.map(n => n.content?.data?.debtId).filter(Boolean)
        );

        for (const debt of debts) {
          if (
            !cancelled &&
            debt.dueDate &&
            Number(debt.amount || 0) > Number(debt.paid || 0) &&
            !scheduledDebtIds.has(debt.id)
          ) {
            const ids = await scheduleDebtNotifications(debt);
            if (ids.length) {
              setData(prev => ({
                ...prev,
                debts: prev.debts.map(d =>
                  d.id === debt.id ? { ...d, notificationIds: ids } : d
                )
              }));
            }
          }
        }
      } catch (e) {
        // Восстановление напоминаний не должно останавливать приложение.
      }
    })();

    return () => { cancelled = true; };
  }, [loaded, data.notificationsEnabled]);

  const dateFilteredTransactions = useMemo(
    () => data.transactions.filter(t => {
      const d = dateKey(t.date);
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    }),
    [data.transactions, dateFrom, dateTo]
  );

  const filteredTransactions = dateFilteredTransactions.filter(t => {
    const q = search.trim().toLowerCase();

    const matchesSearch =
      !q ||
      `${t.title || ''} ${t.category || ''}`
        .toLowerCase()
        .includes(q);

    const matchesType = typeFilter === 'all' || t.type === typeFilter;
    const matchesCategory =
      categoryFilter === 'all' || t.category === categoryFilter;

    return matchesSearch && matchesType && matchesCategory;
  });

  const periodIncome = dateFilteredTransactions
    .filter(t => t.type === 'income')
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const periodExpenses = dateFilteredTransactions
    .filter(t => t.type === 'expense')
    .reduce((s, t) => s + Number(t.amount || 0), 0);

  const periodBalance = periodIncome - periodExpenses;

  function setPreset(value) {
    const now = new Date();
    const today = dateKey(now);
    let from = null;
    let to = null;

    if (value === 'today') from = to = today;
    else if (value === 'week') {
      const d = new Date(now);
      d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      from = dateKey(d);
      to = today;
    } else if (value === 'month') {
      from = dateKey(new Date(now.getFullYear(), now.getMonth(), 1));
      to = today;
    } else if (value === 'year') {
      from = dateKey(new Date(now.getFullYear(), 0, 1));
      to = today;
    }

    setPeriod(value);
    setDateFrom(from);
    setDateTo(to);
  }

  function openCalendar() {
    setCalendarStart(dateFrom || dateKey(new Date()));
    setCalendarEnd(dateTo || null);
    setCalendarStep('start');
    setCalendarMonth(dateFrom ? parseDateKey(dateFrom) : new Date());
    setCalendarVisible(true);
  }

  function chooseCalendarDate(key) {
    if (calendarStep === 'start') {
      setCalendarStart(key);
      setCalendarEnd(null);
      setCalendarStep('end');
    } else {
      let start = calendarStart;
      let end = key;
      if (end < start) [start, end] = [end, start];
      setCalendarStart(start);
      setCalendarEnd(end);
      setCalendarStep('done');
    }
  }

  function applyCalendar() {
    const start = calendarStart || dateKey(new Date());
    const end = calendarEnd || start;
    setDateFrom(start);
    setDateTo(end);
    setPeriod('custom');
    setCalendarVisible(false);
  }

  function openModal(type, goal = null) {
    setAmount('');
    setTitle('');
    setCategory('Другое');
    setSelectedGoal(goal);
    setModal(type);
  }

  function openProfile() {
    setProfileNameInput(data.profile?.name || '');
    setCardHolderInput(data.profile?.cardHolder || 'ABDUVALIEV RUZMAT');
    setCardLast4Input(data.profile?.cardLast4 || '4444');
    setModal('profile');
  }

  function saveProfile() {
    const cardLast4 = cardLast4Input.replace(/\D/g, '').slice(-4);
    if (cardLast4.length !== 4) {
      return Alert.alert('Проверь карту', 'Укажи ровно 4 последние цифры карты.');
    }
    setData(prev => ({
      ...prev,
      profile: {
        ...(prev.profile || {}),
        name: profileNameInput.trim(),
        cardHolder: cardHolderInput.trim() || 'CARD HOLDER',
        cardLast4
      }
    }));
    closeModal();
  }

  function openEditGoal(goal) {
    setEditingGoalId(goal.id);
    setSelectedGoal(goal.id);
    setTitle(goal.title || '');
    setAmount(String(goal.target || ''));
    setModal('editGoal');
  }

  function saveGoalEdits() {
    const value = parseAmount();
    if (!title.trim() || !value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Проверь данные', 'Укажи название цели и корректную сумму.');
    }
    const goal = data.goals.find(g => g.id === editingGoalId);
    if (!goal) return Alert.alert('Ошибка', 'Копилка не найдена.');
    if (value < Number(goal.saved || 0)) {
      return Alert.alert('Слишком маленькая цель', 'Цель не может быть меньше уже накопленной суммы.');
    }
    setData(prev => ({
      ...prev,
      goals: prev.goals.map(g => g.id === editingGoalId
        ? { ...g, title: title.trim(), target: value }
        : g)
    }));
    closeModal();
  }

  function openEditTransaction(transaction) {
    if (!['income', 'expense'].includes(transaction.type)) {
      return Alert.alert('Недоступно для редактирования', 'Пока можно редактировать обычные доходы и расходы. Переводы и движения копилок оставлены без изменений, чтобы не нарушить баланс.');
    }
    setEditingTransactionId(transaction.id);
    setAmount(String(transaction.amount || ''));
    setTitle(transaction.title || '');
    setCategory(transaction.category || 'Другое');
    setSelectedAccountId(transaction.accountId || accounts[0]?.id || 'bank');
    setModal('editTransaction');
  }

  function saveEditedTransaction() {
    const value = parseAmount();
    const old = data.transactions.find(t => t.id === editingTransactionId);
    const newAccount = accounts.find(a => a.id === selectedAccountId);
    if (!old || !newAccount) return Alert.alert('Ошибка', 'Операция или счёт не найдены.');
    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Проверь сумму', 'Введи корректную сумму операции.');
    }

    const oldValue = Number(old.amount || 0);
    const oldAccountId = old.accountId || accounts[0]?.id;
    const oldAccount = accounts.find(a => a.id === oldAccountId);
    const deltaForNewAccount = old.type === 'income' ? value : -value;
    const restoredOldBalance = oldAccount
      ? Number(oldAccount.balance || 0) + (old.type === 'income' ? -oldValue : oldValue)
      : 0;
    const resultingNewBalance = (newAccount.id === oldAccountId
      ? restoredOldBalance
      : Number(newAccount.balance || 0)) + deltaForNewAccount;

    if (old.type === 'expense' && resultingNewBalance < -0.001) {
      return Alert.alert('Недостаточно средств', 'На выбранном счёте не хватит денег для этой операции.');
    }
    if (old.type === 'expense' && available + oldValue - value < -0.001) {
      return Alert.alert('Недостаточно свободных средств', 'После изменения расхода свободный баланс станет отрицательным.');
    }

    setData(prev => ({
      ...prev,
      accounts: prev.accounts.map(a => {
        if (a.id === oldAccountId && a.id === newAccount.id) {
          return { ...a, balance: resultingNewBalance };
        }
        if (a.id === oldAccountId) return { ...a, balance: restoredOldBalance };
        if (a.id === newAccount.id) return { ...a, balance: Number(a.balance || 0) + deltaForNewAccount };
        return a;
      }),
      transactions: prev.transactions.map(t => t.id === editingTransactionId
        ? { ...t, amount: value, title: title.trim() || (old.type === 'income' ? 'Доход' : 'Расход'), category, accountId: newAccount.id }
        : t)
    }));
    closeModal();
  }

  function closeModal() {
    setModal('');
    setSelectedGoal(null);
    setEditingAccountId(null);
    setEditingDebtId(null);
    setPayingDebtId(null);
    setEditingTransactionId(null);
    setEditingGoalId(null);
  }

  function parseAmount() {
    return Number(String(amount).replace(',', '.'));
  }

  function saveBudget() {
    const value = parseAmount();
    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректный лимит.');
    }
    setData(p => ({ ...p, budget: value }));
    closeModal();
    Alert.alert('Бюджет сохранён', `Месячный лимит: ${money(value)}`);
  }

  function addTransaction(type) {
    const value = parseAmount();
    const account = accounts.find(a => a.id === selectedAccountId);

    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректную сумму.');
    }

    if (!account) {
      return Alert.alert('Ошибка', 'Сначала выбери счёт.');
    }

    if (type === 'expense' && value > account.balance) {
      return Alert.alert(
        'Недостаточно средств',
        `На счёте «${account.name}» недостаточно денег.`
      );
    }

    if (type === 'expense' && value > available) {
      return Alert.alert(
        'Недостаточно средств',
        'На свободном балансе недостаточно денег.'
      );
    }

    const transaction = {
      id: Date.now().toString(),
      type,
      amount: value,
      title: title.trim() || (type === 'income' ? 'Доход' : 'Расход'),
      category,
      accountId: account.id,
      date: new Date().toISOString()
    };

    setData(p => ({
      ...p,
      transactions: [transaction, ...p.transactions],
      accounts: p.accounts.map(a =>
        a.id === account.id
          ? {
              ...a,
              balance: Number(a.balance || 0) +
                (type === 'income' ? value : -value)
            }
          : a
      )
    }));

    closeModal();

    if (type === 'expense') {
      const monthSpent = monthlyExpenses + value;
      const limit = Number(data.categoryBudgets?.[category] || 0);

      if (limit > 0 && monthlyExpenses < limit * 0.8 && monthSpent >= limit * 0.8) {
        Alert.alert('Лимит категории',
          `По категории «${category}» использовано ${money(monthSpent)} из ${money(limit)}.`);
      } else if (budget > 0 && monthlyExpenses < budget && monthSpent >= budget) {
        Alert.alert('Бюджет превышен',
          `Превышение: ${money(monthSpent - budget)}.`);
      } else if (budget > 0 && monthlyExpenses < budget * 0.8 && monthSpent >= budget * 0.8) {
        Alert.alert('Внимание: 80% бюджета',
          `Потрачено ${money(monthSpent)} из ${money(budget)}.`);
      }
    }
  }  function addGoal() {
    const value = parseAmount();

    if (!title.trim() || !value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Укажи название цели и сумму.');
    }

    setData(p => ({
      ...p,
      goals: [...p.goals, {
        id: Date.now().toString(),
        title: title.trim(),
        target: value,
        saved: 0
      }]
    }));

    closeModal();
  }

  function deposit() {
    const value = parseAmount();
    const goal = data.goals.find(g => g.id === selectedGoal);

    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи сумму.');
    }
    if (value > available) {
      return Alert.alert('Недостаточно средств', 'Недостаточно свободных денег.');
    }
    if (!goal) return Alert.alert('Ошибка', 'Цель не найдена.');

    const tx = {
      id: Date.now().toString(),
      type: 'savings_deposit',
      amount: value,
      title: `Пополнение: ${goal.title}`,
      category: 'Копилка',
      goalId: goal.id,
      date: new Date().toISOString()
    };

    setData(p => ({
      ...p,
      goals: p.goals.map(g =>
        g.id === selectedGoal
          ? { ...g, saved: Number(g.saved || 0) + value }
          : g
      ),
      transactions: [tx, ...p.transactions]
    }));

    closeModal();
  }

  function withdrawFromGoal() {
    const value = parseAmount();
    const goal = data.goals.find(g => g.id === selectedGoal);

    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректную сумму.');
    }
    if (!goal) return Alert.alert('Ошибка', 'Цель не найдена.');
    if (value > Number(goal.saved || 0)) {
      return Alert.alert('Недостаточно средств', 'В копилке нет такой суммы.');
    }

    const tx = {
      id: Date.now().toString(),
      type: 'savings_withdrawal',
      amount: value,
      title: `Возврат из копилки: ${goal.title}`,
      category: 'Копилка',
      goalId: goal.id,
      date: new Date().toISOString()
    };

    setData(p => ({
      ...p,
      goals: p.goals.map(g =>
        g.id === selectedGoal
          ? { ...g, saved: Math.max(0, Number(g.saved || 0) - value) }
          : g
      ),
      transactions: [tx, ...p.transactions]
    }));

    closeModal();
  }

  function deleteTransaction(id) {
    const remove = () => setData(prev => {
      const transaction = prev.transactions.find(t => t.id === id);
      if (!transaction) return prev;
      const value = Number(transaction.amount || 0);
      let nextAccounts = [...prev.accounts];
      let nextGoals = [...prev.goals];
      let nextDebts = [...prev.debts];

      if (transaction.type === 'income' || transaction.type === 'expense') {
        nextAccounts = nextAccounts.map(a => a.id === transaction.accountId
          ? { ...a, balance: Number(a.balance || 0) + (transaction.type === 'income' ? -value : value) }
          : a);
      } else if (transaction.type === 'transfer') {
        nextAccounts = nextAccounts.map(a => {
          if (a.id === transaction.fromAccountId) return { ...a, balance: Number(a.balance || 0) + value };
          if (a.id === transaction.toAccountId) return { ...a, balance: Number(a.balance || 0) - value };
          return a;
        });
      } else if (transaction.type === 'savings_deposit' || transaction.type === 'savings_withdrawal') {
        nextGoals = nextGoals.map(g => g.id === transaction.goalId
          ? { ...g, saved: Math.max(0, Number(g.saved || 0) + (transaction.type === 'savings_deposit' ? -value : value)) }
          : g);
      }

      if (transaction.debtId) {
        nextDebts = nextDebts.map(d => d.id === transaction.debtId
          ? { ...d, paid: Math.max(0, Number(d.paid || 0) - value) }
          : d);
      }

      return {
        ...prev,
        accounts: nextAccounts,
        goals: nextGoals,
        debts: nextDebts,
        transactions: prev.transactions.filter(t => t.id !== id)
      };
    });

    const message = 'Операция будет удалена, а связанный баланс счёта/копилки и платёж по долгу будут скорректированы.';
    if (Platform.OS === 'web') {
      if (window.confirm('Удалить операцию?\\n\\n' + message)) remove();
      return;
    }
    Alert.alert('Удалить операцию?', message, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: remove }
    ]);
  }

  function deleteGoal(id) {
    const removeGoal = () => {
      setData(p => {
        const goal = p.goals.find(g => g.id === id);
        if (!goal) return p;

        const saved = Number(goal.saved || 0);
        const txs = saved > 0 ? [{
          id: Date.now().toString(),
          type: 'savings_withdrawal',
          amount: saved,
          title: `Возврат при закрытии копилки: ${goal.title}`,
          category: 'Копилка',
          goalId: id,
          date: new Date().toISOString()
        }, ...p.transactions] : p.transactions;

        return {
          ...p,
          goals: p.goals.filter(g => g.id !== id),
          transactions: txs
        };
      });
    };

    const message = 'Копилка будет закрыта и удалена. Накопленные деньги (' +
      money(data.goals.find(g => g.id === id)?.saved || 0) +
      ') вернутся в свободный баланс. История операций сохранится.';

    // React Native Alert не отображает диалог в браузере, поэтому для PWA
    // используем стандартное подтверждение браузера.
    if (Platform.OS === 'web') {
      if (window.confirm('Закрыть копилку?\\n\\n' + message)) removeGoal();
      return;
    }

    Alert.alert('Закрыть копилку?', message, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Закрыть и удалить', style: 'destructive', onPress: removeGoal }
    ]);
  }

  function resetHistory() {
    const message = 'Удалятся только доходы и расходы. Переводы, баланс, цели и накопления сохранятся.';
    const clear = () => {
      setData(p => ({
        ...p,
        transactions: p.transactions.filter(
          t => !['income', 'expense'].includes(t.type)
        )
      }));
      setPreset('all');
      setSearch('');
      setTypeFilter('all');
      setCategoryFilter('all');
      if (Platform.OS === 'web') {
        window.alert('История очищена, остатки счетов сохранены.');
      } else {
        Alert.alert('Готово', 'История очищена, остатки счетов сохранены.');
      }
    };

    if (Platform.OS === 'web') {
      if (window.confirm('Очистить историю?\\n\\n' + message)) clear();
      return;
    }

    Alert.alert('Очистить историю?', message, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Очистить', style: 'destructive', onPress: clear }
    ]);
  }

  // Счета
  function openAddAccount() {
    setAccountName('');
    setAccountType('custom');
    setEditingAccountId(null);
    setModal('account');
  }

  function openEditAccount(account) {
    setAccountName(account.name);
    setAccountType(account.type || 'custom');
    setEditingAccountId(account.id);
    setModal('account');
  }

  function saveAccount() {
    const name = accountName.trim();

    if (!name) {
      return Alert.alert('Внимание', 'Введи название счёта.');
    }

    if (editingAccountId) {
      setData(p => ({
        ...p,
        accounts: p.accounts.map(a =>
          a.id === editingAccountId
            ? { ...a, name, type: accountType }
            : a
        )
      }));
    } else {
      const id = `account_${Date.now()}`;
      setData(p => ({
        ...p,
        accounts: [...p.accounts, {
          id,
          name,
          type: accountType,
          balance: 0
        }]
      }));
      setSelectedAccountId(id);
    }

    closeModal();
  }

  function deleteAccount(account) {
    if (accounts.length <= 1) {
      return Alert.alert('Нельзя удалить', 'В приложении должен остаться хотя бы один счёт.');
    }

    if (Math.abs(Number(account.balance || 0)) > 0.001) {
      return Alert.alert(
        'Сначала переведи деньги',
        `На счёте «${account.name}» есть ${money(account.balance)}. Переведи остаток на другой счёт перед удалением.`
      );
    }

    Alert.alert(
      'Удалить счёт?',
      `Счёт «${account.name}» будет удалён. История операций останется.`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: () => {
            const next = accounts.filter(a => a.id !== account.id);
            setData(p => ({ ...p, accounts: next }));
            if (selectedAccountId === account.id) {
              setSelectedAccountId(next[0].id);
            }
          }
        }
      ]
    );
  }

  function makeTransfer() {
    const value = parseAmount();

    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректную сумму.');
    }
    if (transferFrom === transferTo) {
      return Alert.alert('Внимание', 'Выбери два разных счёта.');
    }

    const from = accounts.find(a => a.id === transferFrom);
    const to = accounts.find(a => a.id === transferTo);

    if (!from || !to) {
      return Alert.alert('Ошибка', 'Один из счетов не найден.');
    }
    if (value > from.balance) {
      return Alert.alert('Недостаточно средств', `На счёте «${from.name}» недостаточно денег.`);
    }

    const tx = {
      id: Date.now().toString(),
      type: 'transfer',
      amount: value,
      title: `Перевод: ${from.name} → ${to.name}`,
      category: 'Перевод',
      fromAccountId: from.id,
      toAccountId: to.id,
      date: new Date().toISOString()
    };

    setData(p => ({
      ...p,
      accounts: p.accounts.map(a => {
        if (a.id === from.id) return { ...a, balance: Number(a.balance || 0) - value };
        if (a.id === to.id) return { ...a, balance: Number(a.balance || 0) + value };
        return a;
      }),
      transactions: [tx, ...p.transactions]
    }));

    closeModal();
    Alert.alert('Готово', `Переведено ${money(value)}.`);
  }

  // ДОЛГИ
  function openAddDebt() {
    setDebtPerson('');
    setDebtDescription('');
    setDebtDirection('owed_to_me');
    setDebtDueDate('');
    setEditingDebtId(null);
    setAmount('');
    setModal('debt');
  }

  function openEditDebt(debt) {
    setDebtPerson(debt.person || '');
    setDebtDescription(debt.title || '');
    setDebtDirection(debt.direction || 'owed_to_me');
    setDebtDueDate(debt.dueDate || '');
    setEditingDebtId(debt.id);
    setAmount(String(debt.amount || ''));
    setModal('debt');
  }

  async function saveDebt() {
    const value = parseAmount();
    const person = debtPerson.trim();
    const description = debtDescription.trim();

    if (!person) {
      return Alert.alert('Внимание', 'Укажи имя человека.');
    }
    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректную сумму долга.');
    }
    if (
      debtDueDate &&
      !/^\d{4}-\d{2}-\d{2}$/.test(debtDueDate)
    ) {
      return Alert.alert('Неверная дата', 'Введи дату в формате ГГГГ-ММ-ДД, например 2026-12-25.');
    }

    if (debtDueDate) {
      const parsed = parseDateKey(debtDueDate);
      if (
        Number.isNaN(parsed.getTime()) ||
        dateKey(parsed) !== debtDueDate
      ) {
        return Alert.alert('Неверная дата', 'Проверь день, месяц и год.');
      }
    }

    const oldDebt = editingDebtId
      ? debts.find(d => d.id === editingDebtId)
      : null;

    if (oldDebt && value < Number(oldDebt.paid || 0)) {
      return Alert.alert(
        'Нельзя изменить сумму',
        'Новая сумма не может быть меньше уже внесённых платежей.'
      );
    }

    const debt = {
      id: editingDebtId || `debt_${Date.now()}`,
      person,
      title: description || 'Долг',
      amount: value,
      paid: Number(oldDebt?.paid || 0),
      direction: debtDirection,
      dueDate: debtDueDate,
      createdAt: oldDebt?.createdAt || new Date().toISOString(),
      notificationIds: []
    };

    if (oldDebt) await cancelDebtNotifications(oldDebt);

    let notificationIds = [];

    if (data.notificationsEnabled && debt.dueDate && debt.amount > debt.paid) {
      try {
        notificationIds = await scheduleDebtNotifications(debt);
      } catch (e) {
        // Долг всё равно сохраняется, даже если уведомление не удалось поставить.
      }
    }

    setData(p => ({
      ...p,
      debts: editingDebtId
        ? p.debts.map(d => d.id === editingDebtId
            ? { ...debt, notificationIds }
            : d)
        : [{ ...debt, notificationIds }, ...p.debts]
    }));

    closeModal();
    Alert.alert('Сохранено', 'Долг добавлен в список.');
  }

  async function deleteDebt(debt) {
    const message = 'Запись о долге будет удалена. Уже созданные операции и остатки счетов не изменятся.';
    const remove = async () => {
      await cancelDebtNotifications(debt);
      setData(p => ({
        ...p,
        debts: p.debts.filter(d => d.id !== debt.id)
      }));
    };

    if (Platform.OS === 'web') {
      if (window.confirm('Удалить долг?\\n\\n' + message)) await remove();
      return;
    }

    Alert.alert('Удалить долг?', message, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: remove }
    ]);
  }

  function addDebtToCalendar(debt) {
    if (!debt?.dueDate) {
      if (Platform.OS === 'web') window.alert('Сначала укажи дату возврата долга.');
      else Alert.alert('Нет даты', 'Сначала укажи дату возврата долга.');
      return;
    }

    const due = parseDateKey(debt.dueDate);
    if (Number.isNaN(due.getTime()) || dateKey(due) !== debt.dueDate) {
      if (Platform.OS === 'web') window.alert('Проверь дату возврата долга.');
      else Alert.alert('Ошибка даты', 'Проверь дату возврата долга.');
      return;
    }

    const remaining = Math.max(0, Number(debt.amount || 0) - Number(debt.paid || 0));
    if (remaining <= 0) {
      if (Platform.OS === 'web') window.alert('Этот долг уже полностью погашен.');
      else Alert.alert('Долг погашен', 'Для закрытого долга напоминание не требуется.');
      return;
    }

    const reminders = [
      {
        date: new Date(due.getFullYear(), due.getMonth(), due.getDate() - 1, 9, 0, 0),
        title: 'Завтра срок возврата долга'
      },
      {
        date: new Date(due.getFullYear(), due.getMonth(), due.getDate(), 9, 0, 0),
        title: 'Сегодня срок возврата долга'
      }
    ].filter(item => item.date > new Date());

    if (!reminders.length) {
      if (Platform.OS === 'web') window.alert('Дата возврата уже прошла. Измени дату долга, чтобы создать напоминание.');
      else Alert.alert('Дата прошла', 'Измени дату долга, чтобы создать напоминание.');
      return;
    }

    const pad = value => String(value).padStart(2, '0');
    const toIcsDate = date =>
      date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) +
      'T' + pad(date.getHours()) + pad(date.getMinutes()) + '00';
    const escapeIcs = value => String(value || '')
      .replace(/\\/g, '\\\\')
      .replace(/\\r?\\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\\.\\d{3}/, '');
    const description = escapeIcs(
      debt.person + ' · ' + (debt.title || 'Долг') + ' · Остаток: ' + money(remaining)
    );

    const events = reminders.map((item, index) => {
      const end = new Date(item.date.getTime() + 30 * 60 * 1000);
      const summary = escapeIcs(item.title);
      return [
        'BEGIN:VEVENT',
        'UID:' + escapeIcs(debt.id) + '-' + index + '@mywallet.local',
        'DTSTAMP:' + stamp,
        'DTSTART:' + toIcsDate(item.date),
        'DTEND:' + toIcsDate(end),
        'SUMMARY:' + summary,
        'DESCRIPTION:' + description,
        'BEGIN:VALARM',
        'TRIGGER:PT0M',
        'ACTION:DISPLAY',
        'DESCRIPTION:' + summary,
        'END:VALARM',
        'END:VEVENT'
      ].join('\\r\\n');
    });

    const calendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//MyWallet//Debt reminders//RU',
      'CALSCALE:GREGORIAN',
      ...events,
      'END:VCALENDAR'
    ].join('\\r\\n');

    const filename = 'MyWallet-debt-' + String(debt.id).replace(/[^a-zA-Z0-9_-]/g, '_') + '.ics';

    if (Platform.OS === 'web') {
      try {
        const blob = new Blob([calendar], { type: 'text/calendar;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
        window.alert('Файл напоминаний подготовлен. Открой его на iPhone и добавь события в календарь.');
      } catch (error) {
        window.alert('Не удалось создать файл календаря. Попробуй ещё раз.');
      }
      return;
    }

    (async () => {
      try {
        const uri = (FileSystem.cacheDirectory || FileSystem.documentDirectory) + filename;
        await FileSystem.writeAsStringAsync(uri, calendar, { encoding: FileSystem.EncodingType.UTF8 });
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(uri, {
            mimeType: 'text/calendar',
            dialogTitle: 'Напоминания MyWallet',
            UTI: 'com.apple.ical.ics'
          });
        } else {
          Alert.alert('Файл создан', 'Файл календаря: ' + filename);
        }
      } catch (error) {
        Alert.alert('Ошибка', 'Не удалось создать файл календаря.');
      }
    })();
  }

  function openDebtPayment(debt) {
    setPayingDebtId(debt.id);
    setAmount(String(Math.max(0, Number(debt.amount || 0) - Number(debt.paid || 0))));
    setSelectedAccountId(selectedAccountId || accounts[0]?.id);
    setModal('debtPayment');
  }

  async function payDebt() {
    const value = parseAmount();
    const debt = debts.find(d => d.id === payingDebtId);
    const account = accounts.find(a => a.id === selectedAccountId);

    if (!debt) return Alert.alert('Ошибка', 'Долг не найден.');
    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректную сумму платежа.');
    }

    const remaining = Math.max(0, Number(debt.amount || 0) - Number(debt.paid || 0));

    if (value > remaining) {
      return Alert.alert('Слишком большая сумма', `Остаток долга: ${money(remaining)}.`);
    }
    if (!account) return Alert.alert('Ошибка', 'Выбери счёт.');

    if (debt.direction === 'i_owe') {
      if (value > Number(account.balance || 0)) {
        return Alert.alert('Недостаточно средств', `На счёте «${account.name}» недостаточно денег.`);
      }
      if (value > available) {
        return Alert.alert('Недостаточно средств', 'На свободном балансе недостаточно денег.');
      }
    }

    const newPaid = Number(debt.paid || 0) + value;
    const isReceiving = debt.direction === 'owed_to_me';

    const transaction = {
      id: `debt_payment_${Date.now()}`,
      type: isReceiving ? 'income' : 'expense',
      amount: value,
      title: isReceiving
        ? `Возврат долга: ${debt.person}`
        : `Погашение долга: ${debt.person}`,
      category: 'Долг',
      accountId: account.id,
      debtId: debt.id,
      date: new Date().toISOString()
    };

    const updatedDebt = { ...debt, paid: newPaid };

    await cancelDebtNotifications(debt);

    let notificationIds = [];

    if (
      data.notificationsEnabled &&
      updatedDebt.dueDate &&
      newPaid < Number(updatedDebt.amount || 0)
    ) {
      notificationIds = await scheduleDebtNotifications(updatedDebt);
    }

    setData(p => ({
      ...p,
      debts: p.debts.map(d =>
        d.id === debt.id ? { ...updatedDebt, notificationIds } : d
      ),
      transactions: [transaction, ...p.transactions],
      accounts: p.accounts.map(a =>
        a.id === account.id
          ? {
              ...a,
              balance: Number(a.balance || 0) + (isReceiving ? value : -value)
            }
          : a
      )
    }));

    closeModal();

    Alert.alert(
      newPaid >= Number(debt.amount || 0) ? 'Долг закрыт!' : 'Платёж записан',
      newPaid >= Number(debt.amount || 0)
        ? 'Долг полностью погашен.'
        : `Осталось: ${money(Number(debt.amount || 0) - newPaid)}.`
    );
  }

  async function enableNotifications() {
    try {
      const granted = await requestNotificationPermission();

      if (!granted) {
        Alert.alert(
          'Нет разрешения',
          'Разреши уведомления для MyWallet в настройках iPhone.'
        );
        return;
      }

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('debt-reminders', {
          name: 'Напоминания о долгах',
          importance: Notifications.AndroidImportance.HIGH,
          sound: 'default'
        });
      }

      setData(p => ({ ...p, notificationsEnabled: true }));

      const updatedDebts = [];

      for (const debt of debts) {
        await cancelDebtNotifications(debt);
        const ids = debt.dueDate &&
          Number(debt.amount || 0) > Number(debt.paid || 0)
          ? await scheduleDebtNotifications(debt)
          : [];

        updatedDebts.push({ ...debt, notificationIds: ids });
      }

      setData(p => ({ ...p, notificationsEnabled: true, debts: updatedDebts }));
      Alert.alert('Уведомления включены', 'Теперь MyWallet будет напоминать о сроках возврата долгов.');
    } catch (e) {
      Alert.alert('Ошибка', 'Не удалось включить уведомления.');
    }
  }

  async function disableNotifications() {
    try {
      for (const debt of debts) {
        await cancelDebtNotifications(debt);
      }
      setData(p => ({
        ...p,
        notificationsEnabled: false,
        debts: p.debts.map(d => ({ ...d, notificationIds: [] }))
      }));
      Alert.alert('Готово', 'Напоминания о долгах отключены.');
    } catch (e) {
      Alert.alert('Ошибка', 'Не удалось отключить уведомления.');
    }
  }

  async function createBackup() {
    try {
      const backup = {
        app: 'MyWallet',
        version: 5,
        exportedAt: new Date().toISOString(),
        ...data,
        selectedAccountId,
        balance
      };

      const filename = `mywallet-backup-${dateKey(new Date())}.json`;
      const uri = FileSystem.documentDirectory + filename;

      await FileSystem.writeAsStringAsync(
        uri,
        JSON.stringify(backup, null, 2),
        { encoding: FileSystem.EncodingType.UTF8 }
      );

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, {
          mimeType: 'application/json',
          dialogTitle: 'Резервная копия MyWallet',
          UTI: 'public.json'
        });
      } else {
        Alert.alert('Готово', `Файл создан: ${filename}`);
      }
    } catch (e) {
      Alert.alert('Ошибка', 'Не удалось создать резервную копию.');
    }
  }

  async function restoreBackup() {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['application/json', 'text/json'],
        copyToCacheDirectory: true
      });

      if (result.canceled || !result.assets?.length) return;

      const content = await FileSystem.readAsStringAsync(
        result.assets[0].uri,
        { encoding: FileSystem.EncodingType.UTF8 }
      );

      const b = JSON.parse(content);

      if (!b || !Array.isArray(b.transactions) || !Array.isArray(b.goals)) {
        return Alert.alert('Неверный файл', 'Это не резервная копия MyWallet.');
      }

      const restored = normalizeData(b);

      Alert.alert(
        'Восстановить данные?',
        `Операций: ${restored.transactions.length}. Счетов: ${restored.accounts.length}. Целей: ${restored.goals.length}. Долгов: ${restored.debts.length}. Текущие данные заменятся.`,
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Восстановить',
            onPress: async () => {
              for (const debt of debts) await cancelDebtNotifications(debt);
              setData(restored);
              const preferred = b.selectedAccountId;
              setSelectedAccountId(
                restored.accounts.some(a => a.id === preferred)
                  ? preferred
                  : restored.accounts[0]?.id
              );
              setPreset('all');
              setRecurringProcessed(true);
              Alert.alert('Успешно', 'Резервная копия восстановлена.');
            }
          }
        ]
      );
    } catch (e) {
      Alert.alert('Ошибка', 'Не удалось прочитать файл резервной копии.');
    }
  }

  function addRecurring() {
    const value = parseAmount();

    if (!title.trim() || !value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Укажи название и корректную сумму.');
    }

    const account = accounts.find(a => a.id === selectedAccountId);
    if (!account) return Alert.alert('Ошибка', 'Выбери счёт.');

    const today = dateKey(new Date());
    const firstDate = nextOccurrence(today, recurringInterval);

    const item = {
      id: `r_${Date.now()}`,
      title: title.trim(),
      amount: value,
      category,
      type: recurringType,
      interval: recurringInterval,
      nextDate: firstDate,
      accountId: account.id,
      active: true
    };

    setData(p => ({ ...p, recurring: [...p.recurring, item] }));
    closeModal();

    Alert.alert('Создано', `Первое начисление запланировано на ${formatDate(firstDate)}.`);
  }

  function toggleRecurring(id) {
    setData(p => ({
      ...p,
      recurring: p.recurring.map(r =>
        r.id === id ? { ...r, active: !r.active } : r
      )
    }));
  }

  function removeRecurring(id) {
    const remove = () => setData(p => ({
      ...p,
      recurring: p.recurring.filter(r => r.id !== id)
    }));

    // React Native Web ignores Alert.alert action buttons, so use the
    // browser's native confirmation dialog on the web build.
    if (Platform.OS === 'web') {
      if (window.confirm('Удалить регулярную операцию?\nБудущие начисления больше не будут выполняться.')) {
        remove();
      }
      return;
    }

    Alert.alert(
      'Удалить регулярную операцию?',
      'Будущее начисление больше не будет выполняться.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить', style: 'destructive', onPress: remove }
      ]
    );
  }

  function saveCategoryBudget() {
    const value = parseAmount();

    if (!value || value <= 0 || !Number.isFinite(value)) {
      return Alert.alert('Внимание', 'Введи корректный лимит.');
    }

    setData(p => ({
      ...p,
      categoryBudgets: {
        ...(p.categoryBudgets || {}),
        [budgetCategory]: value
      }
    }));

    closeModal();
    Alert.alert('Сохранено', `Лимит для категории «${budgetCategory}»: ${money(value)} в месяц.`);
  }

  const Card = ({ children, style }) => (
    <View style={[styles.card, style]}>{children}</View>
  );

  const Button = ({ label, onPress, secondary }) => (
    <TouchableOpacity
      onPress={onPress}
      style={[styles.button, secondary && styles.secondaryButton]}
      activeOpacity={0.8}
    >
      <Text style={[styles.buttonText, secondary && styles.secondaryButtonText]}>
        {label}
      </Text>
    </TouchableOpacity>
  );

  function Header() {
    return (
      <View style={styles.header}>
        <View>
          <View style={styles.brandRow}>
            <LinearGradient colors={['#D9B77B', PURPLE]} style={styles.brandIcon}>
              <Text style={styles.brandIconText}>₸</Text>
            </LinearGradient>
            <Text style={styles.brand}>MY WALLET</Text>
          </View>
          <Text style={styles.subtitle}>Твои финансы. Твои правила. · Профиль — справа</Text>
        </View>
        <TouchableOpacity style={styles.avatar} onPress={openProfile} activeOpacity={0.75}>
          <Text style={styles.avatarText}>
            {(data.profile?.name || 'MW').trim().split(/\s+/).slice(0, 2).map(x => x[0]).join('').toUpperCase()}
          </Text>
        </TouchableOpacity>
      </View>
    );
  }

  function TransactionItem({ item }) {
    const positive = item.type === 'income' || item.type === 'savings_withdrawal';
    const depositTx = item.type === 'savings_deposit';
    const transferTx = item.type === 'transfer';
    const color = transferTx ? GOLD : positive ? GREEN : depositTx ? GOLD : RED;
    const sign = transferTx ? '↔' : positive ? '+' : '−';
    const account = accounts.find(a => a.id === item.accountId);
    const from = accounts.find(a => a.id === item.fromAccountId);
    const to = accounts.find(a => a.id === item.toAccountId);
    let subtitle = `${item.category || 'Другое'} · ${formatDate(item.date)}`;
    if (transferTx) {
      subtitle = `${from?.name || 'Счёт'} → ${to?.name || 'Счёт'} · ${formatDate(item.date)}`;
    } else if (account) {
      subtitle += ` · ${account.name}`;
    }

    return (
      <View style={styles.transaction}>
        <TouchableOpacity
          style={styles.transactionMain}
          onPress={() => openEditTransaction(item)}
          activeOpacity={0.75}
        >
          <View style={[
            styles.transactionIcon,
            { backgroundColor: positive ? '#153B35' : '#302044' }
          ]}>
            <Text style={{ color, fontSize: 20, fontWeight: '900' }}>
              {transferTx ? '⇄' :
                item.type === 'income' ? '↙' :
                  item.type === 'savings_deposit' ? '↓' :
                    item.type === 'savings_withdrawal' ? '↑' : '↗'}
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.transactionTitle}>{item.title}</Text>
            <Text style={styles.smallText}>{subtitle}</Text>
          </View>
          <Text style={{ color, fontWeight: '800', fontSize: 12 }}>
            {sign}{money(item.amount)}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.transactionDelete}
          onPress={() => deleteTransaction(item.id)}
          accessibilityLabel="Удалить операцию"
        >
          <Text style={styles.transactionDeleteText}>×</Text>
        </TouchableOpacity>
      </View>
    );
  }

  function PeriodFilter() {
    const presets = [
      ['today', 'День'],
      ['week', 'Неделя'],
      ['month', 'Месяц'],
      ['year', 'Год'],
      ['all', 'Всё время']
    ];

    return (
      <Card style={styles.filterCard}>
        <View style={styles.sectionHeader}>
          <Text style={styles.filterTitle}>Период</Text>
          <TouchableOpacity onPress={() => setPreset('all')}>
            <Text style={styles.link}>Сбросить</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.periodButtons}>
          {presets.map(([id, label]) => (
            <TouchableOpacity
              key={id}
              onPress={() => setPreset(id)}
              style={[styles.periodButton, period === id && styles.periodButtonActive]}
            >
              <Text style={[
                styles.periodButtonText,
                period === id && styles.periodButtonTextActive
              ]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <TouchableOpacity style={styles.calendarButton} onPress={openCalendar}>
          <Text style={styles.calendarIcon}>▦</Text>
          <View style={{ flex: 1 }}>
            <Text style={styles.calendarButtonTitle}>Выбрать даты</Text>
            <Text style={styles.calendarButtonSubtitle}>
              {dateFrom && dateTo ? `${dateFrom} — ${dateTo}` : 'Произвольный период'}
            </Text>
          </View>
          <Text style={styles.calendarArrow}>›</Text>
        </TouchableOpacity>
      </Card>
    );
  }  function CalendarModal() {
    const year = calendarMonth.getFullYear();
    const month = calendarMonth.getMonth();
    const offset = (new Date(year, month, 1).getDay() + 6) % 7;
    const days = [
      ...Array(offset).fill(null),
      ...Array.from({ length: new Date(year, month + 1, 0).getDate() }, (_, i) => i + 1)
    ];
    while (days.length % 7) days.push(null);

    const content = (
      <View style={styles.calendarOverlay}>
        <View style={styles.calendarModal}>
          <View style={styles.sectionHeader}>
            <Text style={styles.modalTitle}>Выбор периода</Text>
            <TouchableOpacity onPress={() => setCalendarVisible(false)}>
              <Text style={styles.closeButton}>×</Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.calendarInstruction}>
            {calendarStep === 'start' ? 'Выбери начальную дату' : 'Выбери конечную дату'}
          </Text>
          <View style={styles.calendarMonthRow}>
            <TouchableOpacity style={styles.monthArrow}
              onPress={() => setCalendarMonth(new Date(year, month - 1, 1))}>
              <Text style={styles.monthArrowText}>‹</Text>
            </TouchableOpacity>
            <Text style={styles.calendarMonthTitle}>
              {calendarMonth.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}
            </Text>
            <TouchableOpacity style={styles.monthArrow}
              onPress={() => setCalendarMonth(new Date(year, month + 1, 1))}>
              <Text style={styles.monthArrowText}>›</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.calendarGrid}>
            {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(d => (
              <View key={d} style={styles.calendarCell}>
                <Text style={styles.weekDay}>{d}</Text>
              </View>
            ))}
            {days.map((day, i) => day ? (
              <TouchableOpacity key={`${year}-${month}-${day}`}
                style={styles.calendarCell}
                onPress={() => chooseCalendarDate(dateKey(new Date(year, month, day)))}>
                <View style={[
                  styles.calendarDay,
                  (
                    dateKey(new Date(year, month, day)) === calendarStart ||
                    dateKey(new Date(year, month, day)) === calendarEnd
                  ) && styles.calendarDaySelected,
                  calendarStart && calendarEnd &&
                    dateKey(new Date(year, month, day)) > calendarStart &&
                    dateKey(new Date(year, month, day)) < calendarEnd &&
                    styles.calendarDayInRange
                ]}>
                  <Text style={styles.calendarDayText}>{day}</Text>
                </View>
              </TouchableOpacity>
            ) : <View key={`e${i}`} style={styles.calendarCell} />)}
          </View>
          <Button label="Применить период" onPress={applyCalendar} />
          <Button label="Отмена" secondary onPress={() => setCalendarVisible(false)} />
        </View>
      </View>
    );

    // На web/Safari используем обычный overlay вместо портального Modal:
    // так календарь остаётся внутри страницы и не пытается открыть внешнюю страницу.
    if (Platform.OS === 'web') {
      return calendarVisible ? <View style={styles.calendarWebOverlay}>{content}</View> : null;
    }
    return (
      <Modal visible={calendarVisible} transparent animationType="fade"
        onRequestClose={() => setCalendarVisible(false)}>
        {content}
      </Modal>
    );
  }

  function BudgetPanel() {
    const pct = Math.round(budgetProgress * 100);
    const exceeded = budget > 0 && monthlyExpenses > budget;

    return (
      <Card style={styles.budgetCard}>
        <View style={styles.sectionHeader}>
          <View>
            <Text style={styles.budgetTitle}>Месячный бюджет</Text>
            <Text style={styles.smallText}>
              {new Date().toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}
            </Text>
          </View>
          <TouchableOpacity onPress={() => {
            setAmount(String(data.budget || ''));
            setModal('budget');
          }}>
            <Text style={styles.link}>{budget ? 'Изменить' : '+ Установить'}</Text>
          </TouchableOpacity>
        </View>

        {budget ? (
          <>
            <View style={styles.budgetNumbers}>
              <View>
                <Text style={styles.smallText}>Потрачено</Text>
                <Text style={styles.budgetSpent}>{money(monthlyExpenses)}</Text>
              </View>
              <View>
                <Text style={styles.smallText}>Лимит</Text>
                <Text style={styles.budgetLimit}>{money(budget)}</Text>
              </View>
            </View>

            <View style={styles.progressBackground}>
              <View style={[
                styles.progressFill,
                {
                  width: `${Math.min(pct, 100)}%`,
                  backgroundColor: exceeded ? RED : pct >= 80 ? GOLD : PURPLE
                }
              ]} />
            </View>

            <Text style={[
              styles.budgetPercent,
              { color: exceeded ? RED : pct >= 80 ? GOLD : GREEN }
            ]}>
              {pct}% использовано · {
                exceeded ? `Превышение ${money(-budgetRemaining)}` : `Осталось ${money(budgetRemaining)}`
              }
            </Text>
          </>
        ) : (
          <Text style={styles.empty}>Установи лимит, чтобы контролировать расходы.</Text>
        )}
      </Card>
    );
  }

  function Home() {
    return (
      <>
        {!!data.profile?.name && (
          <View style={styles.welcomeBlock}>
            <Text style={styles.welcomeEyebrow}>MY WALLET</Text>
            <Text style={styles.welcomeTitle}>Добро пожаловать, {data.profile.name}</Text>
            <Text style={styles.welcomeSubtitle}>Твои финансы под контролем.</Text>
          </View>
        )}
        <Animated.View style={{
          opacity: homeEntrance,
          transform: [{
            translateY: homeEntrance.interpolate({
              inputRange: [0, 1],
              outputRange: [35, 0]
            })
          }]
        }}>
          <LinearGradient colors={['#68419A', '#39205E', '#1B102E']} style={styles.balanceCard}>
            <View style={styles.bankCardTop}>
              <Text style={styles.bankCardBrand}>MY WALLET</Text>
              <Text style={styles.bankCardSymbol}>✦</Text>
            </View>

            <View style={styles.bankCardChip}>
              <View style={styles.chipLine} />
              <View style={styles.chipLineVertical} />
            </View>

            <Text style={styles.bankCardNumber}>••••  ••••  ••••  {data.profile?.cardLast4 || '4444'}</Text>

            <View style={styles.bankCardBottom}>
              <View>
                <Text style={styles.cardCaption}>CARDHOLDER</Text>
                <Text style={styles.cardHolderName}>{data.profile?.cardHolder || 'ABDUVALIEV RUZMAT'}</Text>
              </View>
              <Text style={styles.bankCardCurrency}>KZT</Text>
            </View>

            <View style={styles.balanceDivider} />
            <Text style={styles.balanceLabel}>ОБЩИЙ БАЛАНС</Text>
            <AnimatedMoney value={balance} style={styles.balance} />

            <View style={styles.balanceRow}>
              <View>
                <Text style={styles.balanceLabel}>СВОБОДНО</Text>
                <AnimatedMoney value={available} style={styles.balanceValue} />
              </View>
              <View>
                <Text style={styles.balanceLabel}>В КОПИЛКАХ</Text>
                <AnimatedMoney value={savings} style={styles.balanceValue} />
              </View>
            </View>
          </LinearGradient>
        </Animated.View>

        <Card style={styles.accountMiniCard}>
          <View style={styles.sectionHeader}>
            <Text style={styles.transactionTitle}>Мои счета · {accounts.length}</Text>
            <TouchableOpacity onPress={() => setScreen('accounts')}>
              <Text style={styles.link}>Все счета →</Text>
            </TouchableOpacity>
          </View>
          {accounts.slice(0, 3).map(a => (
            <TouchableOpacity key={a.id} style={styles.accountMiniRow}
              onPress={() => {
                setSelectedAccountId(a.id);
                setScreen('accounts');
              }}>
              <Text style={styles.accountMiniName}>{a.name}</Text>
              <Text style={styles.accountMiniBalance}>{money(a.balance)}</Text>
            </TouchableOpacity>
          ))}
        </Card>

        <View style={styles.statsRow}>
          <Card style={styles.statCard}>
            <Text style={styles.smallText}>↙ Доходы</Text>
            <AnimatedMoney value={income} style={[styles.statValue, { color: GREEN }]} />
          </Card>
          <Card style={styles.statCard}>
            <Text style={styles.smallText}>↗ Расходы</Text>
            <AnimatedMoney value={expenses} style={[styles.statValue, { color: RED }]} />
          </Card>
        </View>

        <BudgetPanel />

        <Text style={styles.sectionTitle}>Быстрые действия</Text>
        <View style={styles.actions}>
          <Button label="+ Доход" onPress={() => openModal('income')} />
          <Button label="− Расход" secondary onPress={() => openModal('expense')} />
        </View>

        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Последние операции</Text>
          <TouchableOpacity onPress={() => setScreen('operations')}>
            <Text style={styles.link}>Все операции →</Text>
          </TouchableOpacity>
        </View>

        <Card>
          {data.transactions.length
            ? data.transactions.slice(0, 5).map(t => <TransactionItem key={t.id} item={t} />)
            : <Text style={styles.empty}>Пока нет операций. Добавь первый доход или расход!</Text>}
        </Card>
      </>
    );
  }

  function AccountsScreen() {
    return (
      <>
        <Text style={styles.pageSubtitle}>
          Управляй деньгами на разных счетах
        </Text>

        <LinearGradient colors={['#58318B', '#281441']} style={styles.savingsSummary}>
          <Text style={styles.balanceLabel}>ОБЩИЙ БАЛАНС ВСЕХ СЧЕТОВ</Text>
          <AnimatedMoney value={balance} style={styles.balance} />
          <Text style={styles.balanceHint}>
            Свободно после резервов: {money(available)}
          </Text>
        </LinearGradient>

        <View style={styles.actions}>
          <Button label="+ Новый счёт" onPress={openAddAccount} />
          <Button label="⇄ Перевести" secondary onPress={() => {
            setTransferFrom(selectedAccountId);
            setTransferTo(accounts.find(a => a.id !== selectedAccountId)?.id || accounts[0]?.id);
            openModal('transfer');
          }} />
        </View>

        <Text style={styles.sectionTitle}>Все счета</Text>

        {accounts.map(a => (
          <Card key={a.id} style={selectedAccountId === a.id ? styles.selectedAccountCard : null}>
            <TouchableOpacity onPress={() => setSelectedAccountId(a.id)}>
              <View style={styles.sectionHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.accountName}>{a.name}</Text>
                  <Text style={styles.smallText}>
                    {a.type === 'cash' ? 'Наличные' :
                      a.type === 'bank' ? 'Банковская карта' :
                        a.type === 'savings' ? 'Накопительный счёт' : 'Пользовательский счёт'}
                  </Text>
                </View>
                {selectedAccountId === a.id && <Text style={styles.accountSelected}>✓ Выбран</Text>}
              </View>
              <Text style={styles.accountBalance}>{money(a.balance)}</Text>
            </TouchableOpacity>

            <View style={styles.accountActions}>
              <TouchableOpacity onPress={() => openEditAccount(a)}>
                <Text style={styles.link}>Изменить</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => {
                setTransferFrom(a.id);
                setTransferTo(accounts.find(x => x.id !== a.id)?.id || a.id);
                openModal('transfer');
              }}>
                <Text style={styles.link}>Перевести</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => deleteAccount(a)}>
                <Text style={styles.deleteText}>Удалить</Text>
              </TouchableOpacity>
            </View>
          </Card>
        ))}

        <Text style={styles.sectionTitle}>Последние переводы</Text>
        <Card>
          {data.transactions.filter(t => t.type === 'transfer').slice(0, 8).length
            ? data.transactions.filter(t => t.type === 'transfer').slice(0, 8)
              .map(t => <TransactionItem key={t.id} item={t} />)
            : <Text style={styles.empty}>Переводов пока нет.</Text>}
        </Card>

        <Text style={styles.backupHint}>
          Переводы меняют остатки выбранных счетов, но не меняют общий баланс.
          Удаление перевода отменяет его и корректирует остатки обоих счетов.
        </Text>
      </>
    );
  }

  function Operations() {
    const typeOptions = [
      ['all', 'Все'],
      ['income', 'Доходы'],
      ['expense', 'Расходы'],
      ['transfer', 'Переводы'],
      ['savings_deposit', 'В копилку'],
      ['savings_withdrawal', 'Из копилки']
    ];

    const categoryOptions = [
      'all',
      ...new Set(data.transactions.map(t => t.category).filter(Boolean))
    ];

    return (
      <>
        <Text style={styles.pageSubtitle}>Твои финансовые движения</Text>

        <View style={styles.actions}>
          <Button label="+ Доход" onPress={() => openModal('income')} />
          <Button label="− Расход" secondary onPress={() => openModal('expense')} />
        </View>

        <PeriodFilter />

        <TextInput
          style={styles.searchInput}
          placeholder="Поиск по описанию или категории..."
          placeholderTextColor={MUTED}
          value={search}
          onChangeText={setSearch}
        />

        <Text style={styles.inputLabel}>Тип операции</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {typeOptions.map(([id, label]) => (
            <TouchableOpacity key={id} onPress={() => setTypeFilter(id)}
              style={[
                styles.periodButton,
                typeFilter === id && styles.periodButtonActive,
                { marginRight: 7 }
              ]}>
              <Text style={[
                styles.periodButtonText,
                typeFilter === id && styles.periodButtonTextActive
              ]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>

        <Text style={styles.inputLabel}>Категория</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {categoryOptions.map(c => (
            <TouchableOpacity key={c} onPress={() => setCategoryFilter(c)}
              style={[
                styles.periodButton,
                categoryFilter === c && styles.periodButtonActive,
                { marginRight: 7 }
              ]}>
              <Text style={[
                styles.periodButtonText,
                categoryFilter === c && styles.periodButtonTextActive
              ]}>{c === 'all' ? 'Все категории' : c}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>

        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>История операций</Text>
          <Text style={styles.smallText}>{filteredTransactions.length} шт.</Text>
        </View>

        <Card>
          {filteredTransactions.length
            ? filteredTransactions.map(t => <TransactionItem key={t.id} item={t} />)
            : <Text style={styles.empty}>Ничего не найдено</Text>}
        </Card>

        <Text style={styles.smallText}>Нажми на операцию, чтобы изменить доход или расход. Кнопка × удаляет запись и корректирует связанный баланс.</Text>

        <TouchableOpacity style={styles.resetHistoryButton} onPress={resetHistory}>
          <Text style={styles.resetHistoryText}>⌫ Сбросить историю операций</Text>
        </TouchableOpacity>

        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Регулярные платежи</Text>
          <TouchableOpacity onPress={() => {
            setRecurringType('expense');
            setRecurringInterval('monthly');
            openModal('recurring');
          }}>
            <Text style={styles.link}>+ Добавить</Text>
          </TouchableOpacity>
        </View>

        <Card>
          {data.recurring.length
            ? data.recurring.map(r => {
              const a = accounts.find(x => x.id === r.accountId);
              return (
                <View key={r.id} style={styles.recurringRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.transactionTitle}>{r.title}</Text>
                    <Text style={styles.smallText}>
                      {r.type === 'income' ? 'Доход' : 'Расход'} · {r.category} · {a?.name || 'Счёт'}
                    </Text>
                    <Text style={styles.smallText}>
                      {r.interval === 'daily' ? 'Ежедневно' :
                        r.interval === 'weekly' ? 'Еженедельно' : 'Ежемесячно'} · {r.nextDate}
                    </Text>
                  </View>
                  <View>
                    <TouchableOpacity onPress={() => toggleRecurring(r.id)}>
                      <Text style={[styles.link, { color: r.active ? GREEN : MUTED }]}>
                        {r.active ? 'Активен' : 'Пауза'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => removeRecurring(r.id)}>
                      <Text style={styles.deleteText}>Удалить</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              );
            })
            : <Text style={styles.empty}>Регулярных операций пока нет.</Text>}
        </Card>
      </>
    );
  }

  function Savings() {
    return (
      <>
        <LinearGradient colors={['#58318B', '#281441']} style={styles.savingsSummary}>
          <Text style={styles.balanceLabel}>ВСЕГО НАКОПЛЕНО</Text>
          <AnimatedMoney value={savings} style={styles.balance} />
          <Text style={styles.balanceHint}>Свободные средства: {money(available)}</Text>
        </LinearGradient>

        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Мои цели</Text>
          <TouchableOpacity onPress={() => openModal('goal')}>
            <Text style={styles.link}>+ Создать</Text>
          </TouchableOpacity>
        </View>

        {data.goals.length ? data.goals.map(g => {
          const progress = g.target > 0 ? Math.min(Number(g.saved || 0) / g.target, 1) : 0;

          return (
            <Card key={g.id}>
              <View style={styles.sectionHeader}>
                <Text style={styles.goalTitle}>✦ {g.title}</Text>
                <TouchableOpacity onPress={() => openEditGoal(g)} style={{ marginRight: 14 }}>
                  <Text style={styles.link}>Изменить</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => deleteGoal(g.id)}>
                  <Text style={styles.deleteText}>Удалить</Text>
                </TouchableOpacity>
              </View>

              <Text style={styles.goalAmount}>
                {money(g.saved)} <Text style={styles.goalTarget}>/ {money(g.target)}</Text>
              </Text>

              <View style={styles.progressBackground}>
                <LinearGradient colors={[PURPLE, GOLD]}
                  style={[styles.progressFill, { width: `${progress * 100}%` }]} />
              </View>

              <Text style={styles.smallText}>{Math.round(progress * 100)}% накоплено</Text>

              <View style={styles.actions}>
                {progress < 1 && <Button label="+ Пополнить" onPress={() => openModal('save', g.id)} />}
                {Number(g.saved || 0) > 0 &&
                  <Button label="↗ Вернуть" secondary onPress={() => openModal('withdraw', g.id)} />}
              </View>

              {progress >= 1 && <Text style={styles.completed}>Цель достигнута! 🎉</Text>}
            </Card>
          );
        }) : (
          <Card><Text style={styles.empty}>Создай свою первую финансовую цель!</Text></Card>
        )}
      </>
    );
  }

  function DebtsScreen() {
    const getStatus = debt => {
      const remaining = Number(debt.amount || 0) - Number(debt.paid || 0);
      if (remaining <= 0) return 'Погашен';
      if (debt.dueDate && debt.dueDate < dateKey(new Date())) return 'Просрочен';
      return 'Активен';
    };

    return (
      <>
        <Text style={styles.pageSubtitle}>Контролируй, кто кому и сколько должен</Text>

        <View style={styles.debtSummaryGrid}>
          <View style={[styles.debtSummaryCard, { borderColor: GREEN }]}>
            <Text style={styles.smallText}>Должны тебе</Text>
            <Text style={[styles.debtSummaryAmount, { color: GREEN }]}>{money(owedToMe)}</Text>
          </View>
          <View style={[styles.debtSummaryCard, { borderColor: RED }]}>
            <Text style={styles.smallText}>Ты должен</Text>
            <Text style={[styles.debtSummaryAmount, { color: RED }]}>{money(iOwe)}</Text>
          </View>
        </View>

        <View style={styles.debtNotificationCard}>
          <View style={{ flex: 1 }}>
            <Text style={styles.transactionTitle}>Напоминания о долгах</Text>
            <Text style={styles.smallText}>
              {Platform.OS === 'web'
                ? 'Добавляй события в календарь iPhone — без серверов и подписок.'
                : data.notificationsEnabled
                  ? 'Системные уведомления включены'
                  : 'Получай напоминания за день и в день возврата'}
            </Text>
          </View>
          {Platform.OS !== 'web' && (
            <TouchableOpacity
              style={[styles.notificationToggle, data.notificationsEnabled && styles.notificationToggleOn]}
              onPress={data.notificationsEnabled ? disableNotifications : enableNotifications}
            >
              <Text style={styles.notificationToggleText}>
                {data.notificationsEnabled ? 'Выкл.' : 'Включить'}
              </Text>
            </TouchableOpacity>
          )}
        </View>

        {!!overdueDebts && (
          <View style={styles.overdueBanner}>
            <Text style={styles.overdueBannerText}>
              ⚠ Просроченных долгов: {overdueDebts}
            </Text>
          </View>
        )}

        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Мои долги · {debts.length}</Text>
          <TouchableOpacity onPress={openAddDebt}>
            <Text style={styles.link}>+ Добавить</Text>
          </TouchableOpacity>
        </View>

        {debts.length ? debts.map(debt => {
          const remaining = Math.max(0, Number(debt.amount || 0) - Number(debt.paid || 0));
          const status = getStatus(debt);
          const isOwedToMe = debt.direction === 'owed_to_me';

          return (
            <Card key={debt.id} style={status === 'Просрочен' ? styles.overdueDebtCard : null}>
              <View style={styles.sectionHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.debtPerson}>{debt.person}</Text>
                  <Text style={styles.smallText}>{debt.title || 'Долг'}</Text>
                </View>
                <Text style={[
                  styles.debtStatus,
                  { color: status === 'Погашен' ? GREEN : status === 'Просрочен' ? RED : GOLD }
                ]}>{status}</Text>
              </View>

              <Text style={styles.debtDirection}>
                {isOwedToMe ? 'Тебе должны' : 'Ты должен'}
              </Text>

              <Text style={styles.debtRemaining}>{money(remaining)}</Text>
              <Text style={styles.smallText}>
                Всего: {money(debt.amount)} · Оплачено: {money(debt.paid)}
              </Text>

              {!!debt.dueDate && (
                <Text style={styles.smallText}>Срок возврата: {debt.dueDate}</Text>
              )}

              <View style={styles.progressBackground}>
                <View style={[
                  styles.progressFill,
                  {
                    width: `${Math.min(100, Number(debt.amount) > 0 ? Number(debt.paid) / Number(debt.amount) * 100 : 0)}%`,
                    backgroundColor: GREEN
                  }
                ]} />
              </View>

              <View style={styles.debtActions}>
                {remaining > 0 && (
                  <TouchableOpacity onPress={() => openDebtPayment(debt)}>
                    <Text style={styles.link}>{isOwedToMe ? 'Получить платёж' : 'Погасить'}</Text>
                  </TouchableOpacity>
                )}
                {!!debt.dueDate && remaining > 0 && (
                  <TouchableOpacity onPress={() => addDebtToCalendar(debt)}>
                    <Text style={styles.link}>В календарь</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity onPress={() => openEditDebt(debt)}>
                  <Text style={styles.link}>Изменить</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => deleteDebt(debt)}>
                  <Text style={styles.deleteText}>Удалить</Text>
                </TouchableOpacity>
              </View>
            </Card>
          );
        }) : (
          <Card>
            <Text style={styles.empty}>Пока долгов нет. Нажми «Добавить», чтобы записать первый долг.</Text>
          </Card>
        )}
      </>
    );
  }

  function Statistics() {
    const byCategory = {};

    dateFilteredTransactions.filter(t => t.type === 'expense').forEach(t => {
      byCategory[t.category || 'Другое'] =
        (byCategory[t.category || 'Другое'] || 0) + Number(t.amount || 0);
    });

    const sorted = Object.entries(byCategory).sort((a, b) => b[1] - a[1]);
    const year = new Date().getFullYear();

    const ytdIncome = data.transactions
      .filter(t => t.type === 'income' && new Date(t.date).getFullYear() === year)
      .reduce((s, t) => s + Number(t.amount || 0), 0);

    const ytdExpense = data.transactions
      .filter(t => t.type === 'expense' && new Date(t.date).getFullYear() === year)
      .reduce((s, t) => s + Number(t.amount || 0), 0);

    const months = [];

    for (let i = 5; i >= 0; i--) {
      const d = new Date();
      d.setDate(1);
      d.setMonth(d.getMonth() - i);
      const k = monthKey(d);

      months.push({
        label: d.toLocaleDateString('ru-RU', { month: 'short' }),
        income: data.transactions
          .filter(t => t.type === 'income' && monthKey(t.date) === k)
          .reduce((s, t) => s + Number(t.amount || 0), 0),
        expense: data.transactions
          .filter(t => t.type === 'expense' && monthKey(t.date) === k)
          .reduce((s, t) => s + Number(t.amount || 0), 0)
      });
    }

    const max = Math.max(1, ...months.map(m => Math.max(m.income, m.expense)));
    const categorySpentThisMonth = {};

    data.transactions.filter(t =>
      t.type === 'expense' && monthKey(t.date) === currentMonth
    ).forEach(t => {
      categorySpentThisMonth[t.category] =
        (categorySpentThisMonth[t.category] || 0) + Number(t.amount || 0);
    });

    return (
      <>
        <PeriodFilter />

        <LinearGradient colors={['#58318B', '#281441']} style={styles.savingsSummary}>
          <Text style={styles.balanceLabel}>РАСХОДЫ ЗА ПЕРИОД</Text>
          <AnimatedMoney value={periodExpenses} style={styles.balance} />
          <Text style={styles.balanceHint}>Доходы: {money(periodIncome)}</Text>
        </LinearGradient>

        <Text style={styles.sectionTitle}>Расходы по категориям</Text>
        <Card>
          {sorted.length ? sorted.map(([name, value]) => (
            <View key={name} style={styles.categoryStat}>
              <View style={styles.sectionHeader}>
                <Text style={styles.transactionTitle}>{name}</Text>
                <Text style={styles.statValue}>{money(value)}</Text>
              </View>
              <View style={styles.progressBackground}>
                <View style={[
                  styles.progressFill,
                  { width: `${periodExpenses ? value / periodExpenses * 100 : 0}%` }
                ]} />
              </View>
              <Text style={styles.smallText}>
                {Math.round(value / (periodExpenses || 1) * 100)}% расходов
              </Text>
            </View>
          )) : <Text style={styles.empty}>За этот период расходов нет.</Text>}
        </Card>

        <Text style={styles.sectionTitle}>Лимиты по категориям на месяц</Text>
        <Card>
          <Text style={styles.smallText}>
            Установи отдельный месячный лимит для каждой категории расходов.
          </Text>

          {CATEGORIES.filter(c => c !== 'Зарплата').map(c => {
            const limit = Number(data.categoryBudgets?.[c] || 0);
            const spent = Number(categorySpentThisMonth[c] || 0);
            const pct = limit ? Math.min(spent / limit * 100, 100) : 0;

            return (
              <View key={c} style={styles.categoryLimitRow}>
                <View style={styles.sectionHeader}>
                  <Text style={styles.transactionTitle}>{c}</Text>
                  <TouchableOpacity onPress={() => {
                    setBudgetCategory(c);
                    setAmount(String(limit || ''));
                    setModal('categoryBudget');
                  }}>
                    <Text style={styles.link}>{limit ? 'Изменить' : '+ Лимит'}</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.smallText}>
                  {money(spent)} {limit ? `/ ${money(limit)}` : '· лимит не задан'}
                </Text>
                {!!limit && (
                  <View style={styles.progressBackground}>
                    <View style={[
                      styles.progressFill,
                      {
                        width: `${pct}%`,
                        backgroundColor: spent > limit ? RED : pct >= 80 ? GOLD : PURPLE
                      }
                    ]} />
                  </View>
                )}
              </View>
            );
          })}
        </Card>

        <Text style={styles.sectionTitle}>Динамика за 6 месяцев</Text>
        <Card>
          <View style={styles.chartLegend}>
            <Text style={styles.legendIncome}>● Доходы</Text>
            <Text style={styles.legendExpense}>● Расходы</Text>
          </View>

          {months.map((m, i) => (
            <View key={i} style={styles.monthChartRow}>
              <Text style={styles.monthChartLabel}>{m.label}</Text>
              <View style={styles.monthChartBars}>
                <View style={styles.chartBarBackground}>
                  <View style={[styles.chartBarIncome, { width: `${m.income / max * 100}%` }]} />
                </View>
                <View style={styles.chartBarBackground}>
                  <View style={[styles.chartBarExpense, { width: `${m.expense / max * 100}%` }]} />
                </View>
              </View>
            </View>
          ))}
        </Card>

        <Text style={styles.sectionTitle}>Итоги {year} года</Text>
        <Card>
          <View style={styles.sectionHeader}>
            <Text style={styles.smallText}>Доходы</Text>
            <Text style={styles.positiveText}>{money(ytdIncome)}</Text>
          </View>
          <View style={styles.sectionHeader}>
            <Text style={styles.smallText}>Расходы</Text>
            <Text style={styles.negativeText}>{money(ytdExpense)}</Text>
          </View>
          <View style={styles.balanceDivider} />
          <View style={styles.sectionHeader}>
            <Text style={styles.transactionTitle}>Разница</Text>
            <Text style={styles.statValue}>{money(ytdIncome - ytdExpense)}</Text>
          </View>
        </Card>

        <Text style={styles.sectionTitle}>Финансовый итог за период</Text>
        <Card>
          <View style={styles.sectionHeader}>
            <Text style={styles.smallText}>Доходы</Text>
            <Text style={styles.positiveText}>{money(periodIncome)}</Text>
          </View>
          <View style={styles.sectionHeader}>
            <Text style={styles.smallText}>Расходы</Text>
            <Text style={styles.negativeText}>{money(periodExpenses)}</Text>
          </View>
          <View style={styles.balanceDivider} />
          <View style={styles.sectionHeader}>
            <Text style={styles.transactionTitle}>Разница</Text>
            <Text style={styles.statValue}>{money(periodBalance)}</Text>
          </View>
        </Card>

        <Text style={styles.sectionTitle}>Резервная копия</Text>
        <Card>
          <Text style={styles.backupDescription}>
            Сохрани операции, все счета, копилки, бюджеты, регулярные платежи и долги в файл.
          </Text>
          <Button label="↗ Создать резервную копию" onPress={createBackup} />
          <Button label="↙ Восстановить из файла" secondary onPress={restoreBackup} />
          <Text style={styles.backupHint}>
            Восстановление заменит текущие данные содержимым файла.
          </Text>
        </Card>
      </>
    );
  }  function BottomNavigation() {
    const tabs = [
      ['home', '⌂', 'Главная'],
      ['operations', '↕', 'Операции'],
      ['accounts', '▣', 'Счета'],
      ['savings', '◈', 'Копилка'],
      ['debts', '₸', 'Долги'],
      ['statistics', '▥', 'Статистика']
    ];

    return (
      <View style={styles.bottomNav}>
        {tabs.map(([id, icon, label]) => (
          <TouchableOpacity key={id} onPress={() => setScreen(id)} style={styles.tab}>
            <View style={[styles.tabIconWrap, screen === id && styles.tabIconActive]}>
              <Text style={[styles.tabIcon, { color: screen === id ? GOLD : MUTED }]}>
                {icon}
              </Text>
            </View>
            <Text style={[styles.tabLabel, { color: screen === id ? GOLD : MUTED }]}>
              {label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    );
  }

  // Модальное окно вызывается как функция — не превращать в <EntryModal />.
  function EntryModal() {
    const isTx = modal === 'income' || modal === 'expense' || modal === 'editTransaction';
    const isDebtForm = modal === 'debt';
    const isDebtPayment = modal === 'debtPayment';

    const headings = {
      income: 'Новый доход',
      expense: 'Новый расход',
      editTransaction: 'Изменить операцию',
      editGoal: 'Изменить копилку',
      profile: 'Профиль и карта',
      goal: 'Новая цель',
      save: 'Пополнить копилку',
      withdraw: 'Вернуть деньги',
      budget: 'Месячный бюджет',
      recurring: 'Регулярная операция',
      categoryBudget: `Лимит: ${budgetCategory}`,
      account: editingAccountId ? 'Изменить счёт' : 'Новый счёт',
      transfer: 'Перевод между счетами',
      debt: editingDebtId ? 'Изменить долг' : 'Новый долг',
      debtPayment: 'Погашение долга'
    };

    const accountSelector = (
      <>
        <Text style={styles.inputLabel}>Счёт</Text>
        <View style={styles.categoryWrap}>
          {accounts.map(a => (
            <TouchableOpacity key={a.id}
              onPress={() => setSelectedAccountId(a.id)}
              style={[
                styles.category,
                selectedAccountId === a.id && styles.categoryActive
              ]}>
              <Text style={{
                color: selectedAccountId === a.id ? GOLD : LIGHT,
                fontWeight: '600'
              }}>{a.name}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </>
    );

    const currentPayingDebt = debts.find(d => d.id === payingDebtId);
    const payingRemaining = currentPayingDebt
      ? Math.max(0, Number(currentPayingDebt.amount || 0) - Number(currentPayingDebt.paid || 0))
      : 0;

    return (
      <Modal visible={!!modal} transparent animationType="slide" onRequestClose={closeModal}>
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={Platform.OS === 'ios' ? 10 : 0}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="none"
            contentContainerStyle={{ flexGrow: 1, justifyContent: 'flex-end' }}
          >
            <View style={styles.modalCard}>
              <View style={styles.modalHandle} />

              <View style={styles.sectionHeader}>
                <Text style={styles.modalTitle}>{headings[modal]}</Text>
                <TouchableOpacity onPress={closeModal}>
                  <Text style={styles.closeButton}>×</Text>
                </TouchableOpacity>
              </View>

              {modal === 'profile' && (
                <>
                  <Text style={styles.inputLabel}>Твоё имя</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Как к тебе обращаться"
                    placeholderTextColor={MUTED}
                    value={profileNameInput}
                    onChangeText={setProfileNameInput}
                    maxLength={40}
                  />
                  <Text style={styles.inputLabel}>Имя держателя карты</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Например, IVAN IVANOV"
                    placeholderTextColor={MUTED}
                    value={cardHolderInput}
                    onChangeText={setCardHolderInput}
                    maxLength={28}
                    autoCapitalize="characters"
                  />
                  <Text style={styles.inputLabel}>Последние 4 цифры карты</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="4444"
                    placeholderTextColor={MUTED}
                    value={cardLast4Input}
                    onChangeText={value => setCardLast4Input(value.replace(/\D/g, '').slice(0, 4))}
                    keyboardType="number-pad"
                    maxLength={4}
                  />
                  <Text style={styles.smallText}>Полный номер карты не сохраняется — только последние четыре цифры.</Text>
                </>
              )}

              {(modal === 'goal' || modal === 'editGoal' || isTx || modal === 'recurring') && (
                <>
                  <Text style={styles.inputLabel}>
                    {modal === 'goal' || modal === 'editGoal' ? 'Название копилки' : 'Описание'}
                  </Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Например, продукты или зарплата"
                    placeholderTextColor={MUTED}
                    value={title}
                    onChangeText={setTitle}
                    returnKeyType="next"
                  />
                </>
              )}

              {isTx && accountSelector}

              {(isTx || modal === 'recurring') && (
                <>
                  <Text style={styles.inputLabel}>Категория</Text>
                  <View style={styles.categoryWrap}>
                    {CATEGORIES.map(c => (
                      <TouchableOpacity key={c} onPress={() => setCategory(c)}
                        style={[styles.category, category === c && styles.categoryActive]}>
                        <Text style={{
                          color: category === c ? GOLD : LIGHT,
                          fontWeight: '600'
                        }}>{c}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </>
              )}

              {modal === 'recurring' && (
                <>
                  {accountSelector}
                  <Text style={styles.inputLabel}>Тип</Text>
                  <View style={styles.actions}>
                    <Button label="Доход" secondary={recurringType !== 'income'}
                      onPress={() => setRecurringType('income')} />
                    <Button label="Расход" secondary={recurringType !== 'expense'}
                      onPress={() => setRecurringType('expense')} />
                  </View>

                  <Text style={styles.inputLabel}>Повторение</Text>
                  <View style={styles.actions}>
                    <Button label="Ежедневно" secondary={recurringInterval !== 'daily'}
                      onPress={() => setRecurringInterval('daily')} />
                    <Button label="Еженедельно" secondary={recurringInterval !== 'weekly'}
                      onPress={() => setRecurringInterval('weekly')} />
                    <Button label="Ежемесячно" secondary={recurringInterval !== 'monthly'}
                      onPress={() => setRecurringInterval('monthly')} />
                  </View>
                </>
              )}

              {modal === 'categoryBudget' && (
                <>
                  <Text style={styles.inputLabel}>Категория</Text>
                  <View style={styles.categoryWrap}>
                    {CATEGORIES.filter(c => c !== 'Зарплата').map(c => (
                      <TouchableOpacity key={c} onPress={() => setBudgetCategory(c)}
                        style={[styles.category, budgetCategory === c && styles.categoryActive]}>
                        <Text style={{ color: budgetCategory === c ? GOLD : LIGHT }}>{c}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </>
              )}

              {modal === 'account' && (
                <>
                  <Text style={styles.inputLabel}>Название счёта</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Например, Kaspi Gold"
                    placeholderTextColor={MUTED}
                    value={accountName}
                    onChangeText={setAccountName}
                  />

                  <Text style={styles.inputLabel}>Тип счёта</Text>
                  <View style={styles.categoryWrap}>
                    {[
                      ['cash', 'Наличные'],
                      ['bank', 'Банковский'],
                      ['savings', 'Накопительный'],
                      ['custom', 'Другой']
                    ].map(([id, label]) => (
                      <TouchableOpacity key={id} onPress={() => setAccountType(id)}
                        style={[styles.category, accountType === id && styles.categoryActive]}>
                        <Text style={{ color: accountType === id ? GOLD : LIGHT }}>{label}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </>
              )}

              {modal === 'transfer' && (
                <>
                  <Text style={styles.inputLabel}>Откуда</Text>
                  <View style={styles.categoryWrap}>
                    {accounts.map(a => (
                      <TouchableOpacity key={a.id} onPress={() => setTransferFrom(a.id)}
                        style={[styles.category, transferFrom === a.id && styles.categoryActive]}>
                        <Text style={{ color: transferFrom === a.id ? GOLD : LIGHT }}>
                          {a.name}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  <Text style={styles.inputLabel}>Куда</Text>
                  <View style={styles.categoryWrap}>
                    {accounts.map(a => (
                      <TouchableOpacity key={a.id} onPress={() => setTransferTo(a.id)}
                        style={[styles.category, transferTo === a.id && styles.categoryActive]}>
                        <Text style={{ color: transferTo === a.id ? GOLD : LIGHT }}>
                          {a.name}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  <Text style={styles.smallText}>
                    Перевод не изменяет общий баланс, только остатки счетов.
                  </Text>
                </>
              )}

              {isDebtForm && (
                <>
                  <Text style={styles.inputLabel}>Кто участвует в долге?</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Имя человека"
                    placeholderTextColor={MUTED}
                    value={debtPerson}
                    onChangeText={setDebtPerson}
                    returnKeyType="next"
                  />

                  <Text style={styles.inputLabel}>Описание</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="Например, занял на покупку"
                    placeholderTextColor={MUTED}
                    value={debtDescription}
                    onChangeText={setDebtDescription}
                    returnKeyType="next"
                  />

                  <Text style={styles.inputLabel}>Кто кому должен?</Text>
                  <View style={styles.actions}>
                    <Button
                      label="Должны мне"
                      secondary={debtDirection !== 'owed_to_me'}
                      onPress={() => setDebtDirection('owed_to_me')}
                    />
                    <Button
                      label="Я должен"
                      secondary={debtDirection !== 'i_owe'}
                      onPress={() => setDebtDirection('i_owe')}
                    />
                  </View>

                  <Text style={styles.inputLabel}>Дата возврата (необязательно)</Text>
                  <TextInput
                    style={styles.input}
                    placeholder="ГГГГ-ММ-ДД, например 2026-12-25"
                    placeholderTextColor={MUTED}
                    value={debtDueDate}
                    onChangeText={setDebtDueDate}
                    keyboardType="numbers-and-punctuation"
                    maxLength={10}
                  />
                  <Text style={styles.smallText}>
                    Если включить уведомления, приложение напомнит за день и в день возврата.
                  </Text>
                </>
              )}

              {isDebtPayment && (
                <>
                  <Text style={styles.transactionTitle}>
                    {currentPayingDebt?.person || 'Долг'}
                  </Text>
                  <Text style={styles.smallText}>
                    {currentPayingDebt?.direction === 'owed_to_me'
                      ? 'Записываем получение денег на выбранный счёт.'
                      : 'Записываем оплату долга с выбранного счёта.'}
                  </Text>
                  <Text style={styles.inputLabel}>С какого / на какой счёт</Text>
                  {accountSelector}
                  <Text style={styles.smallText}>Остаток долга: {money(payingRemaining)}</Text>
                </>
              )}

              {modal !== 'account' && modal !== 'profile' && (
                <>
                  <Text style={styles.inputLabel}>
                    {modal === 'goal' || modal === 'editGoal' ? 'Целевая сумма' :
                      modal === 'budget' || modal === 'categoryBudget' ? 'Лимит на месяц' :
                        isDebtForm ? 'Общая сумма долга' :
                          isDebtPayment ? 'Сумма платежа' : 'Сумма'}
                  </Text>
                  <TextInput
                    style={styles.input}
                    placeholder="0"
                    placeholderTextColor={MUTED}
                    keyboardType="decimal-pad"
                    value={amount}
                    onChangeText={setAmount}
                  />
                </>
              )}

              {modal === 'withdraw' && selectedGoal && (
                <Text style={styles.smallText}>
                  Доступно: {money(data.goals.find(g => g.id === selectedGoal)?.saved || 0)}
                </Text>
              )}

              {modal === 'transfer' && (
                <Text style={styles.smallText}>
                  На выбранном счёте: {money(accounts.find(a => a.id === transferFrom)?.balance || 0)}
                </Text>
              )}

              {modal === 'account' && editingAccountId && (
                <Text style={styles.smallText}>
                  Остаток на счёте: {money(accounts.find(a => a.id === editingAccountId)?.balance || 0)}
                </Text>
              )}

              {modal !== 'profile' && (
                <Text style={styles.smallText}>Валюта: казахстанский тенге (₸)</Text>
              )}

              <Button
                label={
                  modal === 'income' ? 'Добавить доход' :
                    modal === 'expense' ? 'Добавить расход' :
                      modal === 'goal' ? 'Создать копилку' :
                        modal === 'editGoal' ? 'Сохранить копилку' :
                          modal === 'editTransaction' ? 'Сохранить операцию' :
                            modal === 'profile' ? 'Сохранить профиль' :
                        modal === 'budget' ? 'Сохранить бюджет' :
                          modal === 'categoryBudget' ? 'Сохранить лимит' :
                            modal === 'recurring' ? 'Создать расписание' :
                              modal === 'withdraw' ? 'Вернуть деньги' :
                                modal === 'account' ? (editingAccountId ? 'Сохранить изменения' : 'Создать счёт') :
                                  modal === 'transfer' ? 'Перевести деньги' :
                                    isDebtForm ? (editingDebtId ? 'Сохранить долг' : 'Добавить долг') :
                                      isDebtPayment ? 'Записать платёж' : 'Пополнить'
                }
                onPress={() => {
                  if (modal === 'income') addTransaction('income');
                  else if (modal === 'expense') addTransaction('expense');
                  else if (modal === 'goal') addGoal();
                  else if (modal === 'editGoal') saveGoalEdits();
                  else if (modal === 'editTransaction') saveEditedTransaction();
                  else if (modal === 'profile') saveProfile();
                  else if (modal === 'save') deposit();
                  else if (modal === 'withdraw') withdrawFromGoal();
                  else if (modal === 'budget') saveBudget();
                  else if (modal === 'recurring') addRecurring();
                  else if (modal === 'categoryBudget') saveCategoryBudget();
                  else if (modal === 'account') saveAccount();
                  else if (modal === 'transfer') makeTransfer();
                  else if (modal === 'debt') saveDebt();
                  else if (modal === 'debtPayment') payDebt();
                }}
              />

              <Button label="Отмена" secondary onPress={closeModal} />
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    );
  }

  if (!loaded || !introDone) {
    return (
      <LinearGradient colors={[BG, '#281441', BG]} style={styles.intro}>
        <StatusBar barStyle="light-content" backgroundColor={BG} />
        <Text style={styles.introSymbol}>✦</Text>
        <Text style={styles.introTitle}>DEUS VULT</Text>
        <View style={styles.introDivider} />
        <Text style={styles.introSubtitle}>MY WALLET</Text>
      </LinearGradient>
    );
  }

  const screenTitles = {
    home: 'Твой кошелёк',
    operations: 'Операции',
    accounts: 'Мои счета',
    savings: 'Накопления',
    debts: 'Долги',
    statistics: 'Статистика'
  };

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor={BG} />
      <Header />

      <ScrollView
        style={styles.content}
        contentContainerStyle={{ paddingBottom: 28 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
      >
        <Text style={styles.pageTitle}>{screenTitles[screen]}</Text>
        {screen === 'home' && Home()}
        {screen === 'operations' && Operations()}
        {screen === 'accounts' && AccountsScreen()}
        {screen === 'savings' && Savings()}
        {screen === 'debts' && DebtsScreen()}
        {screen === 'statistics' && Statistics()}
      </ScrollView>

      <BottomNavigation />
      {EntryModal()}
      <CalendarModal />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  welcomeBlock: {
    paddingHorizontal: 2,
    paddingTop: 2,
    paddingBottom: 12
  },
  welcomeEyebrow: {
    color: GOLD,
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 2
  },
  welcomeTitle: {
    color: LIGHT,
    fontSize: 21,
    fontWeight: '900',
    marginTop: 5
  },
  welcomeSubtitle: {
    color: MUTED,
    fontSize: 12,
    marginTop: 4
  },
  calendarDayInRange: {
    backgroundColor: '#7651A4'
  },
  intro: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center'
  },
  introSymbol: {
    color: GOLD,
    fontSize: 22,
    marginBottom: 24
  },
  introTitle: {
    color: GOLD,
    fontSize: 35,
    fontWeight: '900',
    letterSpacing: 5
  },
  introDivider: {
    width: 65,
    height: 1,
    backgroundColor: PURPLE,
    marginVertical: 19
  },
  introSubtitle: {
    color: '#B9A5D5',
    fontSize: 11,
    letterSpacing: 5,
    fontWeight: '700'
  },
  container: {
    flex: 1,
    backgroundColor: BG,
    paddingTop: Platform.OS === 'android' ? 25 : 0
  },
  header: {
    paddingHorizontal: 22,
    paddingVertical: 16,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  brandIcon: {
    width: 34,
    height: 34,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  brandIconText: {
    color: '#21152F',
    fontSize: 19,
    fontWeight: '900'
  },
  brand: {
    color: GOLD,
    fontSize: 20,
    fontWeight: '900',
    letterSpacing: 2
  },
  subtitle: {
    color: MUTED,
    fontSize: 11,
    marginTop: 5
  },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 15,
    backgroundColor: CARD,
    borderWidth: 1,
    borderColor: '#63448A',
    alignItems: 'center',
    justifyContent: 'center'
  },
  avatarText: {
    color: GOLD,
    fontSize: 13,
    fontWeight: '900'
  },
  content: {
    flex: 1,
    paddingHorizontal: 18
  },
  pageTitle: {
    color: LIGHT,
    fontSize: 24,
    fontWeight: '900',
    marginTop: 8,
    marginBottom: 18
  },
  pageSubtitle: {
    color: MUTED,
    fontSize: 13,
    marginBottom: 13
  },
  card: {
    backgroundColor: CARD,
    padding: 17,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: '#392850',
    marginBottom: 14
  },
  balanceCard: {
    padding: 24,
    borderRadius: 27,
    marginBottom: 16,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#986FD0'
  },
  bankCardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 25
  },
  bankCardBrand: {
    color: LIGHT,
    fontSize: 17,
    fontWeight: '900',
    letterSpacing: 3
  },
  bankCardSymbol: {
    color: GOLD,
    fontSize: 27
  },
  bankCardChip: {
    width: 43,
    height: 32,
    borderRadius: 7,
    backgroundColor: '#DCC48D',
    borderWidth: 1,
    borderColor: '#F5E3B5',
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
    marginBottom: 20
  },
  chipLine: {
    position: 'absolute',
    width: '100%',
    height: 1,
    backgroundColor: '#967B4C'
  },
  chipLineVertical: {
    position: 'absolute',
    width: 1,
    height: '100%',
    backgroundColor: '#967B4C'
  },
  bankCardNumber: {
    color: LIGHT,
    fontSize: 19,
    fontWeight: '800',
    letterSpacing: 2,
    marginBottom: 23
  },
  bankCardBottom: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end'
  },
  cardCaption: {
    color: '#C8B4DF',
    fontSize: 9,
    letterSpacing: 1.5,
    marginBottom: 6
  },
  cardHolderName: {
    color: '#FFF',
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 1
  },
  bankCardCurrency: {
    color: GOLD,
    fontSize: 16,
    fontWeight: '900',
    letterSpacing: 2
  },
  balanceLabel: {
    color: '#D9C6F2',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.2
  },
  balance: {
    color: LIGHT,
    fontSize: 30,
    fontWeight: '900',
    marginVertical: 13
  },
  balanceHint: {
    color: '#D6C4EB',
    fontSize: 12
  },
  balanceDivider: {
    height: 1,
    backgroundColor: '#FFFFFF30',
    marginVertical: 18
  },
  balanceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between'
  },
  balanceValue: {
    color: GOLD,
    fontSize: 15,
    fontWeight: '900',
    marginTop: 8
  },
  statsRow: {
    flexDirection: 'row',
    gap: 11
  },
  statCard: {
    flex: 1,
    minWidth: 0,
    marginBottom: 16,
    padding: 15
  },
  statValue: {
    color: LIGHT,
    fontWeight: '900',
    fontSize: 13,
    marginTop: 11
  },
  sectionTitle: {
    color: LIGHT,
    fontSize: 17,
    fontWeight: '900',
    marginVertical: 13
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  actions: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 15
  },
  button: {
    backgroundColor: GOLD,
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    marginTop: 12
  },
  secondaryButton: {
    backgroundColor: '#302044',
    borderWidth: 1,
    borderColor: '#7651A4'
  },
  buttonText: {
    color: '#24152F',
    fontWeight: '900',
    fontSize: 13
  },
  secondaryButtonText: {
    color: GOLD
  },
  link: {
    color: GOLD,
    fontWeight: '800',
    fontSize: 12
  },
  smallText: {
    color: MUTED,
    fontSize: 11,
    marginTop: 5
  },
  empty: {
    color: MUTED,
    textAlign: 'center',
    paddingVertical: 25,
    lineHeight: 22,
    fontSize: 13
  },
  transaction: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#FFFFFF12',
    gap: 8
  },
  transactionMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11
  },
  transactionDelete: {
    width: 30,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
    backgroundColor: '#351B2B'
  },
  transactionDeleteText: {
    color: RED,
    fontSize: 22,
    fontWeight: '800',
    lineHeight: 25
  },
  transactionIcon: {
    width: 43,
    height: 43,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center'
  },
  transactionTitle: {
    color: LIGHT,
    fontSize: 13,
    fontWeight: '800'
  },
  savingsSummary: {
    padding: 24,
    borderRadius: 25,
    marginBottom: 18,
    borderWidth: 1,
    borderColor: '#986FD0'
  },
  goalTitle: {
    color: LIGHT,
    fontSize: 15,
    fontWeight: '900',
    flex: 1
  },
  goalAmount: {
    color: LIGHT,
    fontSize: 19,
    fontWeight: '900',
    marginVertical: 13
  },
  goalTarget: {
    color: MUTED,
    fontSize: 13,
    fontWeight: '500'
  },
  deleteText: {
    color: RED,
    fontSize: 11,
    fontWeight: '800'
  },
  progressBackground: {
    height: 9,
    backgroundColor: '#342449',
    borderRadius: 10,
    overflow: 'hidden',
    marginVertical: 9
  },
  progressFill: {
    height: '100%',
    backgroundColor: PURPLE,
    borderRadius: 10
  },
  completed: {
    color: GOLD,
    marginTop: 14,
    fontWeight: '900'
  },
  categoryStat: {
    marginBottom: 19
  },
  positiveText: {
    color: GREEN,
    fontWeight: '900'
  },
  negativeText: {
    color: RED,
    fontWeight: '900'
  },
  bottomNav: {
    flexDirection: 'row',
    backgroundColor: '#180F25',
    borderTopWidth: 1,
    borderTopColor: '#392850',
    paddingTop: 8,
    paddingBottom: Platform.OS === 'ios' ? 9 : 12
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3
  },
  tabIconWrap: {
    width: 42,
    height: 30,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center'
  },
  tabIconActive: {
    backgroundColor: '#39264F',
    borderWidth: 1,
    borderColor: '#7651A4'
  },
  tabIcon: {
    fontSize: 19,
    fontWeight: '900'
  },
  tabLabel: {
    fontSize: 9,
    fontWeight: '800'
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: '#08040ECC',
    justifyContent: 'flex-end'
  },
  modalCard: {
    backgroundColor: '#211531',
    padding: 23,
    paddingBottom: 35,
    borderTopLeftRadius: 29,
    borderTopRightRadius: 29,
    borderTopWidth: 1,
    borderColor: '#7651A4',
    maxHeight: '92%'
  },
  modalHandle: {
    width: 43,
    height: 4,
    borderRadius: 5,
    backgroundColor: '#8D75A9',
    alignSelf: 'center',
    marginBottom: 19
  },
  modalTitle: {
    color: LIGHT,
    fontSize: 20,
    fontWeight: '900'
  },
  closeButton: {
    color: GOLD,
    fontSize: 28
  },
  inputLabel: {
    color: LIGHT,
    fontWeight: '800',
    fontSize: 13,
    marginTop: 17,
    marginBottom: 8
  },
  input: {
    backgroundColor: '#302044',
    borderWidth: 1,
    borderColor: '#60447E',
    color: LIGHT,
    borderRadius: 14,
    padding: 15,
    fontSize: 16
  },
  searchInput: {
    backgroundColor: '#302044',
    borderWidth: 1,
    borderColor: '#60447E',
    color: LIGHT,
    borderRadius: 14,
    padding: 14,
    fontSize: 14,
    marginTop: 12
  },
  categoryWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8
  },
  category: {
    backgroundColor: '#302044',
    borderWidth: 1,
    borderColor: '#49325F',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10
  },
  categoryActive: {
    backgroundColor: '#513477',
    borderColor: GOLD
  },
  filterCard: {
    padding: 14,
    marginTop: 5
  },
  filterTitle: {
    color: LIGHT,
    fontSize: 15,
    fontWeight: '900'
  },
  periodButtons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
    marginTop: 14
  },
  periodButton: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: 11,
    backgroundColor: '#302044',
    borderWidth: 1,
    borderColor: '#49325F'
  },
  periodButtonActive: {
    backgroundColor: '#513477',
    borderColor: GOLD
  },
  periodButtonText: {
    color: MUTED,
    fontSize: 11,
    fontWeight: '800'
  },
  periodButtonTextActive: {
    color: GOLD
  },
  calendarButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#302044',
    borderRadius: 15,
    padding: 13,
    marginTop: 13,
    borderWidth: 1,
    borderColor: '#60447E'
  },
  calendarIcon: {
    color: GOLD,
    fontSize: 23,
    marginRight: 12
  },
  calendarButtonTitle: {
    color: LIGHT,
    fontSize: 13,
    fontWeight: '900'
  },
  calendarButtonSubtitle: {
    color: MUTED,
    fontSize: 11,
    marginTop: 4
  },
  calendarArrow: {
    color: GOLD,
    fontSize: 27
  },
  calendarOverlay: {
    flex: 1,
    backgroundColor: '#08040EDB',
    justifyContent: 'center',
    padding: 17
  },
  calendarWebOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 9999,
    elevation: 20
  },
  calendarModal: {
    backgroundColor: '#211531',
    padding: 19,
    borderRadius: 25,
    borderWidth: 1,
    borderColor: '#7651A4'
  },
  calendarInstruction: {
    color: MUTED,
    fontSize: 12,
    marginTop: 8
  },
  calendarMonthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 19,
    marginBottom: 13
  },
  calendarMonthTitle: {
    color: LIGHT,
    fontSize: 17,
    fontWeight: '900'
  },
  monthArrow: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#302044',
    alignItems: 'center',
    justifyContent: 'center'
  },
  monthArrowText: {
    color: GOLD,
    fontSize: 27,
    lineHeight: 30
  },
  calendarGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap'
  },
  calendarCell: {
    width: '14.2857%',
    height: 42,
    alignItems: 'center',
    justifyContent: 'center'
  },
  weekDay: {
    color: GOLD,
    fontSize: 11,
    fontWeight: '900'
  },
  calendarDay: {
    width: 34,
    height: 34,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center'
  },
  calendarDaySelected: {
    backgroundColor: GOLD
  },
  calendarDayText: {
    color: LIGHT,
    fontSize: 12,
    fontWeight: '700'
  },
  budgetCard: {
    borderColor: '#7651A4',
    padding: 17
  },
  budgetTitle: {
    color: LIGHT,
    fontSize: 16,
    fontWeight: '900'
  },
  budgetNumbers: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 19
  },
  budgetSpent: {
    color: LIGHT,
    fontSize: 20,
    fontWeight: '900',
    marginTop: 5
  },
  budgetLimit: {
    color: GOLD,
    fontSize: 16,
    fontWeight: '900',
    marginTop: 7
  },
  budgetPercent: {
    fontSize: 12,
    fontWeight: '900',
    marginTop: 6
  },
  chartLegend: {
    flexDirection: 'row',
    gap: 18,
    marginBottom: 18
  },
  legendIncome: {
    color: GREEN,
    fontSize: 11,
    fontWeight: '800'
  },
  legendExpense: {
    color: RED,
    fontSize: 11,
    fontWeight: '800'
  },
  monthChartRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 15,
    gap: 12
  },
  monthChartLabel: {
    color: MUTED,
    width: 35,
    fontSize: 11,
    fontWeight: '800'
  },
  monthChartBars: {
    flex: 1,
    gap: 5
  },
  chartBarBackground: {
    height: 8,
    backgroundColor: '#342449',
    borderRadius: 8,
    overflow: 'hidden'
  },
  chartBarIncome: {
    height: '100%',
    backgroundColor: GREEN,
    borderRadius: 8
  },
  chartBarExpense: {
    height: '100%',
    backgroundColor: RED,
    borderRadius: 8
  },
  backupDescription: {
    color: MUTED,
    fontSize: 12,
    lineHeight: 20
  },
  backupHint: {
    color: MUTED,
    fontSize: 10,
    lineHeight: 16,
    marginTop: 14
  },
  recurringRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#FFFFFF12'
  },
  categoryLimitRow: {
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#FFFFFF12'
  },
  resetHistoryButton: {
    padding: 15,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: '#71364D',
    backgroundColor: '#351B2B',
    alignItems: 'center',
    marginTop: 8,
    marginBottom: 18
  },
  resetHistoryText: {
    color: RED,
    fontSize: 13,
    fontWeight: '900'
  },
  accountMiniCard: {
    borderColor: '#7651A4'
  },
  accountMiniRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#FFFFFF12'
  },
  accountMiniName: {
    color: LIGHT,
    fontSize: 12,
    fontWeight: '700'
  },
  accountMiniBalance: {
    color: GOLD,
    fontSize: 12,
    fontWeight: '900'
  },
  accountName: {
    color: LIGHT,
    fontSize: 16,
    fontWeight: '900'
  },
  accountBalance: {
    color: GOLD,
    fontSize: 24,
    fontWeight: '900',
    marginTop: 16
  },
  accountSelected: {
    color: GREEN,
    fontSize: 11,
    fontWeight: '900'
  },
  accountActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 17,
    paddingTop: 13,
    borderTopWidth: 1,
    borderTopColor: '#FFFFFF12'
  },
  selectedAccountCard: {
    borderColor: GOLD,
    borderWidth: 1.5
  },
  debtSummaryGrid: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 13
  },
  debtSummaryCard: {
    flex: 1,
    backgroundColor: CARD,
    borderWidth: 1,
    borderRadius: 18,
    padding: 14
  },
  debtSummaryAmount: {
    fontSize: 15,
    fontWeight: '900',
    marginTop: 10
  },
  debtNotificationCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: CARD,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: '#7651A4',
    padding: 15,
    marginBottom: 14
  },
  notificationToggle: {
    paddingHorizontal: 13,
    paddingVertical: 10,
    backgroundColor: '#302044',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#7651A4'
  },
  notificationToggleOn: {
    backgroundColor: '#153B35',
    borderColor: GREEN
  },
  notificationToggleText: {
    color: GOLD,
    fontSize: 11,
    fontWeight: '900'
  },
  overdueBanner: {
    backgroundColor: '#351B2B',
    borderWidth: 1,
    borderColor: RED,
    borderRadius: 13,
    padding: 13,
    marginBottom: 12
  },
  overdueBannerText: {
    color: RED,
    fontWeight: '900',
    fontSize: 12
  },
  overdueDebtCard: {
    borderColor: RED
  },
  debtPerson: {
    color: LIGHT,
    fontSize: 16,
    fontWeight: '900'
  },
  debtStatus: {
    fontSize: 11,
    fontWeight: '900'
  },
  debtDirection: {
    color: MUTED,
    fontSize: 11,
    marginTop: 15
  },
  debtRemaining: {
    color: GOLD,
    fontSize: 23,
    fontWeight: '900',
    marginTop: 5
  },
  debtActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    borderTopColor: '#FFFFFF12',
    marginTop: 12,
    paddingTop: 14
  }
});