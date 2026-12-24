import { defineStore } from "pinia";

export const useSessionStore = defineStore("session", {
  state: () => ({ authenticated: false, expired: false, revision: 0 }),
  actions: {
    authenticate() {
      this.revision++;
      this.authenticated = true;
      this.expired = false;
    },
    clear(expired = false) {
      this.revision++;
      this.authenticated = false;
      this.expired = expired;
    },
  },
});
