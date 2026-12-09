/**
 * Firebase Web App & GitHub Repository Configuration
 * =================================================
 * Paste your Firebase Web App config from:
 *   Firebase Console -> Project Settings -> General -> Your apps -> Web app
 *
 * Note: Firebase Web API keys are safe to commit in client-side code;
 * access control is enforced by `firestore.rules`.
 *
 * Alternatively, you can configure this directly in the browser via the
 * Settings modal (saved in your browser's localStorage).
 */
window.JOBFINDER_CONFIG = {
  firebase: {
    apiKey: "AIzaSyAHf4-mjsPbuP42Ncy29hdvnxKF5zl0Qdc",
    authDomain: "jobfinder-dced2.firebaseapp.com",
    projectId: "jobfinder-dced2",
    storageBucket: "jobfinder-dced2.firebasestorage.app",
    messagingSenderId: "983932396617",
    appId: "1:983932396617:web:92ab94257012d48ab30b98"
  },
  github: {
    owner: "vshaldb",
    repo: "JobFinder",
    workflowFile: "fetch-jobs.yml",
    branch: "main"
  }
};
