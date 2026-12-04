import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from "firebase/auth";

// Firebase *web* configuration is public by design (it only identifies the project).
// Real protection comes from: (1) "Authorized domains" in Firebase Authentication and
// (2) restricting this API key to your website domains in Google Cloud Console -> Credentials.
// Firebase is used ONLY to obtain a Google ID token, which our server verifies itself.
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyCaP0gU3rPjaw8859wHWRYve7hIQZoheKg",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "project-ea3ce.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "project-ea3ce",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:442425642170:web:5cfa1584017d37fe9c8683"
};

export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export { signInWithPopup, signOut };
export default app;
