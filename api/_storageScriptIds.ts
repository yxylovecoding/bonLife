import { createHash } from 'node:crypto';

// Exact source fingerprints: changed or new Redis scripts must receive an
// explicitly reviewed SQL transaction port. Never guess or execute Lua in SQL.
export const STORAGE_SCRIPT_IDS = {
  'ff6d6633e38a194960562b8d88e50e3ef6e3d7a90a3b521cd6737718f8c5706c': 'bonlife-native-cas', // original data CAS and receipt
  'f1c1c087b1e07265bcd6db68461f4d92c5eddec292309e12106ed9b6c5878917': 'move-clothes', // MOVE_CLOTHES
  "3e026d744a9ca2e7ed3dea7ea2ab96a2c867f3c3d632c33a7f34dcf620d8c985": "save-well", // SAVE_WELL
  'f3fbe77889cedb7cf08eb4692371af7fb3c7960b76559c7be435943cfb27ee20': 'read-make-quota', // READ_MAKE_QUOTA
  '877136d8c4f71a457b61728ffbab0948edbdbbdc94142c16f50f25643f400573': 'save-clothes', // SAVE_CLOTHES
  '2072bbda9166cb2a6dd95c091af8899cb7f66b0cffb4757d90163944e1089a35': 'save-periods', // _bonLife.ts:70
  'a8ece85b84d90375c90e79cd7941faa68e5d8f6c1f2b184cb2861a1f282db5fb': 'save-life-entry', // SAVE_LIFE_ENTRY
  '6c50b2210556421f0b90f513616098c44ca0baf10eba069a473971db8987b7bf': 'photo-sizes', // READ_PHOTO_SIZES
  'fadbcefd074a43c2a42a697b9594dd59cfa2ae5fb76e0990fedd434035f2a11a': 'compress-photo', // COMPRESS_PHOTO
  'afeb9c4d540f6ccec562bf417fee764c2632d4fea5f9ac0b7296b5a0d3d04764': 'migrate-photo', // MIGRATE_PHOTO
  '8ef42dfc80ab76feea9871a048b5900eb66cc89c86ada259ee3e8ee06275b144': 'read-photo', // READ_PHOTO
  '5551fd42e2fcd7ddedfea11654500ed7f5f37c0be075e951bc8e03f3eeb8f02d': 'wear-page', // READ_WEAR_PAGE
  '9f854ece6c3c838b524c283a33661ced5d1ae0bdf7b59f5b6c6f7b4cc8913de6': 'release-email', // _dailyEmail.ts:73
  '42ef10274e4b3df3a077b0d424796d05b1e981aeaa97418cca49ed0c1be6a5f9': 'save-done', // _lifeDone.ts:96
  '11ae0f7ca2138d4c00e37db90375cd1b83151b8b7477feb53bc5fe0cb0cea18d': 'save-outlook-done', // _lifeDoneOutlook.ts:62
  '73d721613f7ec00a1a4d5d02b86dd04e15d0aed07914d336370a32f67fc6cb2d': 'save-training', // _lifeTraining.ts:218
  '58c1e79c3e95626750ef05e2e74a7f650a45d44acbee56a3fa9df61b30d58631': 'release-lock', // _outlookSync.ts:25
  'a87e04a1816e4a665e6519df6789d9bf9db34d3ddcf183496b35ba8987a8cdc2': 'renew-outlook-lock', // _outlookWrite.ts:41
  '612fcba62858af46534a0b2b8de65e8137f32bb3a0a23223d6a5db95066886cc': 'release-lock', // _ticktickLock.ts:10
  'ef500d4710651811d9614a5d119851752921a384c58b2f1419ae9b73950307c9': 'reserve-make', // _outlookWrite.ts:125
  '5124013c1a67bc9e3c3192880260c6146dbe204d1abe591eba22fecce2f7e3fa': 'compare-set', // compareAndSet
  'ee777d2617f5ee956cad6e3207e68a18b46a3da6a7eaabe3126059476f700780': 'consume-bonfit-bind', // CONSUME_BONFIT_BIND
  '78be33d3b5604da58bcfd4b313e5567adbbaa889a2b93205034a55649ac8333d': 'revoke-bonfit-bind', // REVOKE_BONFIT_BIND
  'eac5f28e7eae4d3858034247a72640fe53a44bc54d3bd0d2194d3fc27b7d531e': 'consume-site-bind', // CONSUME_SITE_BIND
  'bfa16de1a0e026b7d1c71fbacdf1b2c49a53d2563734eb313909744087cae055': 'update-bonlife-preview', // legacy before R1/E1
  '93eda6a46a02639fec827bb50898306c671dc5df56da6a2bcaed58496b9bd11f': 'update-bonlife-preview', // before third-key index guard fix
  '7469d918fcef6cd37d3c0b3ef4b1993e15397c36831653e6784595e97ae48bca': 'update-bonlife-preview', // delete-only receipt first slice
  '4c3142d7ca804033d9eb82be475ac3c0ebae1fe5acb232d0082c6db4b5af1742': 'update-bonlife-preview', // before receipt proof persistence
  '860fabbc677a569a5c363adc8888c10579b37a2c85b233ca7112bde79420b8ec': 'update-bonlife-preview', // all todo operations, eyes add only
  '5956642aa45d2cde5c289b959fd10af2121d7159cc9e9668993f58d393ccd8d0': 'write-bonlife-record', // WRITE_BONLIFE_RECORD (_bonLifeRecords.ts)
  '75836cc93e54c7d52497fad57a6cf9b9c038b7d0ad4cff112a92c4ab026e1156': 'clear-pending-op', // CLEAR_PENDING_OP (_bonfitBind.ts)
  'b1aae71d96d4851e0ebd4b5b485b3b4b7ad9f53daf9341dffe89ecc36ce472f4': 'register-bonlife-pending', // REGISTER_BONLIFE_PENDING
  '077f4afaa12c0452e55782129e0fd9f6556ffe9780cda1d2376eb3ea557f2527': 'ack-bonlife-pending', // before durable idempotency receipt
  'ea5c40e16bb0d24e8c0ad52d673221a42e1e99374d375dbf4845817bf58ca9ac': 'ack-bonlife-pending', // before receipt TTL preservation fix
  '3dcc307e51d87c49b3f0ab7d53577cda8b6bef8ceb91ac8a4b19805cc28e99b1': 'ack-bonlife-pending', // delete-only receipt first slice
  '77b517e6dbdcc55ace0e2360df2b5f31b660dcd0657fdf17cb177bf0d8762dd7': 'ack-bonlife-pending', // before strict receipt ownership checks
  '1aea878ca1cc766cfcd50553c0b6c88b34f4da654f1988dfdebad042c30d8f1b': 'ack-bonlife-pending', // before no-date add receipt support
  '1dd8469b0ffab741b6f7cf8d0e7dfcd20760f2f19fd295292aa4036d14f98112': 'ack-bonlife-pending', // before null and undefined missing-slot handling
  '7e7c890135f91c2ae404f70029ae6f856d9d37c61f8e52b9335027185d61ee9c': 'ack-bonlife-pending', // ACK_BONLIFE_PENDING
  'a940574fbbbe806edbc80d776121e984607afafdda15ec292422ac55ffc7062c': 'update-bonlife-preview', // UPDATE_BONLIFE_PREVIEW
  'e838ef81df21b3fb56330bd0098714884b43433d8bdac23459287ea91c1f7f63': 'commit-minitool-day', // COMMIT_MINITOOL_DAY
  '43afebbe6b0bac39e968829744bb543b914b7aa4a9b9bb7d0f1d9befb64b5e08': 'cancel-minitool-preview', // CANCEL_MINITOOL_PREVIEW
  '2a8d68fad9b52e509c5f9d682dd3bd7d3630d254de1057a27da8b26875bc0f7f': 'c10-create',
  'a519db847823e346b45f6fb0993efa2b3964f0ffc11711e6c16fbff917749176': 'c10-commit',
  'd9703f25e2c08d45f10f7edc708d9967b78c6a32f848484a35a7cad91aeac514': 'c10-result',
  'fe401c705d1837667196c51d1091cf44cb086d7146a6ff751a2114839221e076': 'c10-cancel',
} as const;
export type StorageOperation = typeof STORAGE_SCRIPT_IDS[keyof typeof STORAGE_SCRIPT_IDS];
export function storageOperation(script: string): StorageOperation {
  const hash = createHash('sha256').update(script.trim()).digest('hex');
  const operation = STORAGE_SCRIPT_IDS[hash as keyof typeof STORAGE_SCRIPT_IDS];
  if (!operation) throw new Error('Unsupported storage transaction');
  return operation;
}
