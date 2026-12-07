import { APP_CONFIG, readStore } from './config.js';

export const state = {
  apiUrl: readStore('finstage_api_url', 'konser_api_url', APP_CONFIG.defaultApiUrl),
  email: readStore('finstage_email', 'konser_email', ''),
  token: readStore('finstage_token', 'konser_token', ''),
  eventId: readStore('finstage_event_id', '', ''),
  eventName: readStore('finstage_event_name', '', ''),
  soundOn: readStore('finstage_sound', '', 'on') !== 'off',
  activeTab: 'beranda',
  user: null,
  events: [],
  dashboard: null,
  categories: [],
  expenses: [],
  userBanks: {},
  auditLogs: [],
  notaBase64: '',
  buktiReimbBase64: '',
  returnBuktiBase64: '',
  selectedReimbIds: [],
  batchReimbIds: [],
  pendingRoute: null,
  modalStack: [],
  reimbFilter: 'semua',
  reimbSearch: '',
  needs: [],
  berandaSubtab: 'peti-kas',
  needFilterStatus: 'semua',
  needFilterKategori: 'semua',
  needFilterBidang: 'semua',
  activeNeedId: '',
  activeNeedName: ''
};

export function resetEventState() {
  state.dashboard = null;
  state.categories = [];
  state.expenses = [];
  state.userBanks = {};
  state.auditLogs = [];
  state.notaBase64 = '';
  state.buktiReimbBase64 = '';
  state.returnBuktiBase64 = '';
  state.selectedReimbIds = [];
  state.batchReimbIds = [];
  state.needs = [];
  state.berandaSubtab = 'peti-kas';
  state.needFilterStatus = 'semua';
  state.needFilterKategori = 'semua';
  state.needFilterBidang = 'semua';
  state.activeNeedId = '';
  state.activeNeedName = '';
}
