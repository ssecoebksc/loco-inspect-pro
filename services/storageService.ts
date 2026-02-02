
import { supabase } from './supabase';
import { Inspection, User } from '../types';
import { PostgrestResponse } from '@supabase/supabase-js';

const INSPECTIONS_TABLE = 'inspections';
const USERS_TABLE = 'users';
const PHOTOS_BUCKET = 'loco-photos';

const DEFAULT_USERS: User[] = [
  { id: '1', username: 'Super Admin', hrmsId: 'ADMINX', password: 'password', role: 'admin' },
  { id: '2', username: 'S. Kumar', hrmsId: 'KUMARS', password: 'password', role: 'technician' },
  { id: '3', username: 'R. Singh', hrmsId: 'SINGHR', password: 'password', role: 'supervisor' }
];

/**
 * Troubleshooting Helper: Formats Supabase errors into user-friendly instructions.
 */
const handleSupabaseError = (error: any, context: string) => {
  console.error(`Supabase ${context}:`, error);
  
  const isRLSError = error.message?.toLowerCase().includes('row-level security') || 
                     error.code === '42501' || 
                     error.status === 403 ||
                     error.error === 'New row violates row-level security policy';

  if (isRLSError) {
    if (context.includes('Storage')) {
      return new Error(
        `STORAGE PERMISSION DENIED:\n\nYour 'loco-photos' bucket exists, but you haven't allowed uploads in the 'Policies' tab.\n\nFIX IN SUPABASE SQL EDITOR:\n\n` +
        `CREATE POLICY "Allow Public Upload" ON storage.objects FOR INSERT WITH CHECK (bucket_id = '${PHOTOS_BUCKET}');\n\n` +
        `CREATE POLICY "Allow Public View" ON storage.objects FOR SELECT USING (bucket_id = '${PHOTOS_BUCKET}');`
      );
    }
    return new Error(
      `DATABASE PERMISSION DENIED:\n\nRow-Level Security (RLS) is blocking the '${context}' table.\n\nFIX IN SUPABASE SQL EDITOR:\n\n` +
      `ALTER TABLE ${context} ENABLE ROW LEVEL SECURITY;\n` +
      `CREATE POLICY "Public Access" ON ${context} FOR ALL USING (true) WITH CHECK (true);`
    );
  }
  
  if (error.message?.includes('column') && error.message?.includes('does not exist')) {
    const missingCol = error.message.match(/column "(.*?)"/)?.[1] || "last_modified";
    return new Error(
      `DATABASE MISMATCH:\n\nThe table '${context}' is missing the column '${missingCol}'.\n\n` +
      `FIX IN SUPABASE SQL EDITOR:\n` +
      `ALTER TABLE ${context} ADD COLUMN IF NOT EXISTS ${missingCol} ${missingCol.includes('last_modified') ? 'bigint' : 'text'};\n\n` +
      `Then click 'Reload PostgREST' in Settings -> API.`
    );
  }

  return new Error(`${context} failed: ${error.message}`);
};

const mapRowToInspection = (row: any): Inspection => ({
  id: row.id,
  locoNumber: row.loco_number || row.locoNumber,
  baseShed: row.base_shed || row.baseShed,
  schedule: row.schedule,
  pantographNumber: row.pantograph_number || row.pantographNumber,
  photoUrl: row.photo_url || row.photoUrl,
  timestamp: row.timestamp,
  userId: row.user_id || row.userId,
  syncStatus: row.sync_status || row.syncStatus,
  lastModified: row.last_modified || row.lastModified || Date.now()
});

const mapRowToUser = (row: any): User => ({
  id: row.id,
  username: row.username,
  hrmsId: row.hrms_id || row.hrmsId || '',
  password: row.password,
  role: row.role
});

export const storageService = {
  subscribeToInspections: (callback: (inspections: Inspection[]) => void) => {
    // We fetch without ordering to avoid DB errors if last_modified column is missing
    supabase.from(INSPECTIONS_TABLE)
      .select('*')
      .then(({ data, error }: PostgrestResponse<any>) => {
        if (error) {
          console.error("Initial fetch error:", error.message);
          return;
        }
        if (data) {
          // Sort in memory to be safe against schema mismatches
          const mapped = data.map(mapRowToInspection).sort((a, b) => b.lastModified - a.lastModified);
          callback(mapped);
        }
      });

    return supabase
      .channel('public:inspections')
      .on('postgres_changes', { event: '*', schema: 'public', table: INSPECTIONS_TABLE }, async () => {
        const { data } = await supabase.from(INSPECTIONS_TABLE).select('*');
        if (data) {
          const mapped = data.map(mapRowToInspection).sort((a, b) => b.lastModified - a.lastModified);
          callback(mapped);
        }
      })
      .subscribe();
  },

  subscribeToUsers: (callback: (users: User[]) => void) => {
    supabase.from(USERS_TABLE).select('*').then(async ({ data, error }: PostgrestResponse<any>) => {
      if (error) {
        console.warn("Users sync error:", error.message);
        return;
      }
      
      if (!data || data.length === 0) {
        const mappedDefaults = DEFAULT_USERS.map(u => ({
          id: u.id,
          username: u.username,
          hrms_id: u.hrmsId,
          password: u.password,
          role: u.role
        }));
        const { error: insertError } = await supabase.from(USERS_TABLE).insert(mappedDefaults);
        if (insertError) console.error("Seed failed:", insertError.message);
        callback(DEFAULT_USERS);
      } else {
        callback(data.map(mapRowToUser));
      }
    });

    return supabase
      .channel('public:users')
      .on('postgres_changes', { event: '*', schema: 'public', table: USERS_TABLE }, async () => {
        const { data } = await supabase.from(USERS_TABLE).select('*');
        if (data) callback(data.map(mapRowToUser));
      })
      .subscribe();
  },

  saveInspection: async (inspection: Inspection): Promise<void> => {
    try {
      // 1. Convert photo to blob
      const base64Data = inspection.photoUrl.split(',')[1];
      const binaryData = atob(base64Data);
      const array = new Uint8Array(binaryData.length);
      for (let i = 0; i < binaryData.length; i++) {
        array[i] = binaryData.charCodeAt(i);
      }
      const blob = new Blob([array], { type: 'image/jpeg' });
      const fileName = `${inspection.id}.jpg`;
      
      // 2. Upload to Storage
      const { error: uploadError } = await supabase.storage
        .from(PHOTOS_BUCKET)
        .upload(fileName, blob, { contentType: 'image/jpeg', upsert: true });

      if (uploadError) {
        throw handleSupabaseError(uploadError, 'Storage (loco-photos)');
      }

      // 3. Get Public URL
      const { data: { publicUrl } } = supabase.storage.from(PHOTOS_BUCKET).getPublicUrl(fileName);

      // 4. Insert Record to Database
      const { error: dbError } = await supabase.from(INSPECTIONS_TABLE).insert({
        id: inspection.id,
        loco_number: inspection.locoNumber,
        base_shed: inspection.baseShed,
        schedule: inspection.schedule,
        pantograph_number: inspection.pantographNumber,
        photo_url: publicUrl,
        timestamp: inspection.timestamp,
        user_id: inspection.userId,
        sync_status: 'synced',
        last_modified: inspection.lastModified
      });

      if (dbError) {
        throw handleSupabaseError(dbError, 'inspections');
      }
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  },

  deleteInspection: async (id: string): Promise<void> => {
    const { error } = await supabase.from(INSPECTIONS_TABLE).delete().eq('id', id);
    if (error) throw handleSupabaseError(error, 'inspections');
    await supabase.storage.from(PHOTOS_BUCKET).remove([`${id}.jpg`]);
  },

  saveUser: async (user: User): Promise<void> => {
    const { error } = await supabase.from(USERS_TABLE).insert({
      id: user.id,
      username: user.username,
      hrms_id: user.hrmsId,
      password: user.password,
      role: user.role
    });
    
    if (error) {
      throw handleSupabaseError(error, 'users');
    }
  },

  updateUser: async (userId: string, updates: Partial<User>): Promise<void> => {
    const dbUpdates: any = {};
    if (updates.username) dbUpdates.username = updates.username;
    if (updates.hrmsId) dbUpdates.hrms_id = updates.hrmsId;
    if (updates.password) dbUpdates.password = updates.password;
    if (updates.role) dbUpdates.role = updates.role;

    const { error } = await supabase.from(USERS_TABLE).update(dbUpdates).eq('id', userId);
    if (error) throw handleSupabaseError(error, 'users');
  },

  deleteUser: async (userId: string): Promise<void> => {
    const { error } = await supabase.from(USERS_TABLE).delete().eq('id', userId);
    if (error) throw handleSupabaseError(error, 'users');
  }
};
