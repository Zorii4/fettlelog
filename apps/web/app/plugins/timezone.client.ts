export default defineNuxtPlugin(() => {
  const timezone = useState(
    "timezone",
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  );
  try {
    const saved = localStorage.getItem("fettle_timezone");
    if (saved) {
      new Intl.DateTimeFormat("en", { timeZone: saved });
      timezone.value = saved;
    }
  } catch {
    // Keep the browser's timezone if storage is unavailable or invalid.
  }
});
