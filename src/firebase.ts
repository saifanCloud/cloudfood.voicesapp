import { initializeApp } from 'firebase/app';
import { initializeFirestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

// Initialize core Firebase client
const app = initializeApp(firebaseConfig);

// Initialize Firestore database instance with experimentalForceLongPolling enabled for sandboxed connection stability
export const db = initializeFirestore(app, {
  experimentalForceLongPolling: true,
}, firebaseConfig.firestoreDatabaseId);
