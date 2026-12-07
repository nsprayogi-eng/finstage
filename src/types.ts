export const SUPER_ADMIN_EMAIL = 'admin@finstage.id';

export type UserRole = 'admin' | 'pic';

export interface UserRecord {
  email: string;
  nama: string;
  peran: UserRole;
  bidang: string;
  is_super_admin?: boolean;
  bank_nama?: string;
  bank_rekening?: string;
  bank_atas_nama?: string;
}

export interface EventRecord {
  event_id: string;
  nama_event: string;
  tanggal_event: string;
  status: 'aktif' | 'selesai';
}

export interface ApiRequestPayload {
  action?: string;
  email?: string;
  token?: string;
  pin?: string;
  event_id?: string;
  nama_event?: string;
  tanggal_event?: string;
  status?: string;
  salin_kategori?: boolean;
  id?: string | number;
  ids?: string[];
  rowIndex?: number;
  client_id?: string;
  tanggal?: string;
  nominal?: number | string;
  pagu?: number | string;
  sumber?: string;
  catatan?: string;
  bidang?: string;
  kategori?: string;
  keterangan?: string;
  vendor?: string;
  dibayar_dari?: string;
  notaBase64?: string;
  allow_duplicate?: boolean;
  tgl_reimburs?: string;
  buktiBase64?: string;
  aktif?: string | boolean | number;
  target_email?: string;
  nama?: string;
  peran?: string;
  pinBaru?: string;
  imageBase64?: string;
  bank_nama?: string;
  bank_rekening?: string;
  bank_atas_nama?: string;
  limit?: number;
  nama_item?: string;
  jumlah?: number | string;
  satuan?: string;
  estimasi_biaya?: number | string;
  need_id?: string;
}

export interface ApiResponse {
  ok: boolean;
  code?: string;
  error?: string;
  [key: string]: unknown;
}
