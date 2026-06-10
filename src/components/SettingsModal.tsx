import React, { useState, useEffect } from "react";
import { motion, AnimatePresence } from "motion/react";
import { X, Key, Eye, EyeOff, Save, Trash2, CheckCircle, Info } from "lucide-react";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onApiKeyChange: (newKey: string) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onApiKeyChange,
}) => {
  const [apiKey, setApiKey] = useState<string>("");
  const [showKey, setShowKey] = useState<boolean>(false);
  const [isSaved, setIsSaved] = useState<boolean>(false);
  const [errorStatus, setErrorStatus] = useState<string>("");

  useEffect(() => {
    if (isOpen) {
      // Fetch currently stored key on open
      try {
        const storedKey = localStorage.getItem("GEMINI_API_KEY") || "";
        setApiKey(storedKey);
        setIsSaved(!!storedKey);
        setErrorStatus("");
      } catch (e) {
        console.error("Failed to read GEMINI_API_KEY from localStorage:", e);
      }
    }
  }, [isOpen]);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorStatus("");
    
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      setErrorStatus("Kunci API tidak boleh kosong.");
      return;
    }

    try {
      localStorage.setItem("GEMINI_API_KEY", trimmedKey);
      onApiKeyChange(trimmedKey);
      setIsSaved(true);
      
      // Temporary check indicator
      const event = new CustomEvent("api-key-updated", { detail: trimmedKey });
      window.dispatchEvent(event);

      // Brief success visual feedback
      setTimeout(() => {
        onClose();
      }, 700);
    } catch (err: any) {
      setErrorStatus("Gagal menyimpan kunci API ke penyimpanan lokal browser.");
    }
  };

  const handleDelete = () => {
    try {
      localStorage.removeItem("GEMINI_API_KEY");
      setApiKey("");
      setIsSaved(false);
      onApiKeyChange("");
      setErrorStatus("");

      const event = new CustomEvent("api-key-updated", { detail: "" });
      window.dispatchEvent(event);
    } catch (err: any) {
      setErrorStatus("Gagal menghapus kunci API.");
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div 
          id="settings-modal-backdrop"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs select-none"
          onClick={onClose}
        >
          <motion.div
            id="settings-modal-card"
            initial={{ opacity: 0, scale: 0.95, y: 15 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 15 }}
            transition={{ type: "spring", duration: 0.4 }}
            className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-6 overflow-hidden relative text-slate-100"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-slate-800 pb-4 mb-5">
              <div className="flex items-center space-x-2.5">
                <div className="p-2 bg-blue-500/10 rounded-xl">
                  <Key className="w-5 h-5 text-blue-400" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white tracking-tight">
                    Pengaturan API Gemini
                  </h3>
                  <p className="text-4xs font-medium text-slate-400 uppercase tracking-widest font-mono mt-0.5">
                    Secrets & Keys
                  </p>
                </div>
              </div>
              <button
                id="settings-modal-close-btn"
                onClick={onClose}
                className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white transition-colors cursor-pointer"
                title="Tutup"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Hint alert */}
            <div className="bg-slate-850 border border-slate-800/80 rounded-xl p-3.5 mb-5 flex items-start gap-3">
              <Info className="w-4 h-4 text-blue-400 mt-0.5 flex-shrink-0" />
              <div className="text-[11px] leading-relaxed text-slate-300">
                Jika kuota gratisan server utama/bawaan sedang habis, Anda dapat menginput <strong className="text-white">API Key Gemini pribadi</strong> milik Anda sendiri di bawah ini. Key akan disimpan aman di browser Anda dan dikirim ke server via header terenkripsi demi keamanan.
              </div>
            </div>

            {/* Status Indicator Bar */}
            <div className="mb-5 flex items-center justify-between text-4xs font-bold font-mono uppercase tracking-wider bg-slate-850/50 py-2 px-3.5 rounded-lg border border-slate-800/60">
              <span className="text-slate-400">Status Kunci Sekarang:</span>
              {isSaved ? (
                <span className="text-emerald-400 flex items-center gap-1 bg-emerald-500/10 px-2 py-0.5 rounded-md border border-emerald-500/20">
                  <CheckCircle className="w-3 h-3" /> Key Pribadi Aktif
                </span>
              ) : (
                <span className="text-blue-400 bg-blue-500/10 px-2 py-0.5 rounded-md border border-blue-500/20">
                  Server Bawaan (Gratis)
                </span>
              )}
            </div>

            {/* Input Form */}
            <form onSubmit={handleSave} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-350 flex justify-between items-center px-1">
                  <span>Gemini API Key</span>
                  <a 
                    href="https://aistudio.google.com/apikey" 
                    target="_blank" 
                    rel="noreferrer" 
                    className="text-3xs text-blue-400 hover:underline hover:text-blue-300 font-medium"
                  >
                    Dapatkan Key Baru ↗
                  </a>
                </label>
                <div className="relative">
                  <input
                    id="gemini-api-key-input"
                    type={showKey ? "text" : "password"}
                    placeholder="AIzaSy..."
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200 placeholder-slate-600 focus:outline-none focus:border-blue-500 font-mono transition-colors"
                    required
                  />
                  <button
                    id="settings-toggle-key-btn"
                    type="button"
                    onClick={() => setShowKey(!showKey)}
                    className="absolute right-3 top-2.5 p-1 rounded hover:bg-slate-800/70 text-slate-400 hover:text-white transition-colors cursor-pointer"
                    title={showKey ? "Sembunyikan" : "Tampilkan"}
                  >
                    {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {errorStatus && (
                <div id="settings-error-msg" className="bg-rose-500/15 border border-rose-500/20 text-rose-400 text-[11px] font-semibold p-2.5 rounded-lg text-center">
                  {errorStatus}
                </div>
              )}

              {/* Actions Footer */}
              <div className="flex gap-2.5 pt-2 border-t border-slate-800/80 mt-2">
                {isSaved && (
                  <button
                    id="settings-delete-btn"
                    type="button"
                    onClick={handleDelete}
                    className="flex-shrink-0 px-3.5 py-2.5 bg-slate-950/60 text-slate-400 hover:text-rose-400 rounded-xl border border-slate-800 hover:border-rose-500/20 transition-all font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                    title="Hapus Key Pribadi"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>Hapus Key</span>
                  </button>
                )}
                <button
                  id="settings-save-btn"
                  type="submit"
                  className="flex-1 px-4 py-2.5 bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 transition-all shadow-md cursor-pointer"
                >
                  <Save className="w-4 h-4" />
                  <span>{isSaved ? "Simpan Perubahan" : "Simpan & Aktifkan"}</span>
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
