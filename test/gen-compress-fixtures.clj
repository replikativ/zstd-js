;; Writes test/compress-fixtures/*.zst: what zstd-java writes for seeded
;; synthetic inputs chosen to reach the compressor's rarer paths. The tests
;; decompress each frame to recover its input, compress that with compress.mjs
;; and require the same bytes. Inputs in test/compress-inputs/*.raw (found by
;; searching, e.g. ones that reach the FSE normalization corner case) are
;; compressed too.
;;
;;   node test/gen-inputs.mjs
;;   clojure -Sdeps '{:deps {org.replikativ/zstd-java {:mvn/version "0.1.15"}}}' -M test/gen-compress-fixtures.clj
;;
;; The fixtures are zstd-java 0.1.15's output (generated from its release
;; branch with {:local/root "../zstd-pure"} before it was on Clojars). 0.1.14
;; discards a Huffman table built for a block it stores raw (0.1.13 kept it, see
;; test/compress-inputs/stale.raw); 0.1.15 sorts byte 0 with the other symbols
;; when building Huffman codes, which changes most frames.
(import '[org.replikativ.zstd ZstdJavaCompressor] '[java.util Arrays Random]
        '[java.io ByteArrayOutputStream])

(def rnd (Random. 7))

(defn text [n]
  ;; EDN-like records, the shape of a serialized index node
  (let [sb (StringBuilder.)]
    (loop [i 0]
      (when (< (.length sb) n)
        (.append sb (str "{:db/id " (+ 1000 i) " :name \"n-" (.nextInt rnd 3000)
                         "\" :age " (.nextInt rnd 90) " :tags [:t" (.nextInt rnd 12) "]}\n"))
        (recur (inc i))))
    (Arrays/copyOf (.getBytes (.toString sb) "UTF-8") (int n))))

(defn random [n] (let [b (byte-array n)] (.nextBytes rnd b) b))

(defn small-alphabet [n k]
  ;; k distinct bytes, skewed: few Huffman symbols (raw weight encoding)
  (let [b (byte-array n)]
    (dotimes [i n] (aset b i (unchecked-byte (+ 97 (min (dec k) (int (Math/abs (* 2 (.nextGaussian rnd)))))))))
    b))

(defn tokens [n vocab width]
  ;; random tokens from a small vocabulary: many short matches, little literal
  (let [v (vec (repeatedly vocab #(random width))) out (ByteArrayOutputStream.)]
    (while (< (.size out) n) (.write out ^bytes (v (.nextInt rnd vocab))))
    (Arrays/copyOf (.toByteArray out) (int n))))

(defn low-alphabet [n k]
  ;; bytes 0..k-1, skewed: a Huffman table with few symbols (raw weights)
  (let [b (byte-array n)]
    (dotimes [i n] (aset b i (unchecked-byte (min (dec k) (int (Math/abs (* 2 (.nextGaussian rnd))))))))
    b))

(defn letters [n]
  ;; uniform lowercase letters: few matches, many Huffman-coded literals
  (let [b (byte-array n)] (dotimes [i n] (aset b i (unchecked-byte (+ 97 (.nextInt rnd 26))))) b))

(defn rle-literals
  ;; 5008 random 16-byte tokens, each followed by a fixed 8-byte filler (its
  ;; matches keep the match finder from accelerating past the tokens), then
  ;; each token once more behind an 'x'. The second block starts exactly at an
  ;; 'x' (24 * 5008 + 17 * 640 = 131072), so all its literals are 'x' and are
  ;; coded as RLE
  []
  (let [ts (java.util.ArrayList. ^java.util.Collection (vec (repeatedly 5008 #(random 16))))
        filler (.getBytes "ABCDEFGH" "UTF-8")
        out (ByteArrayOutputStream.)]
    (doseq [t ts] (.write out ^bytes t) (.write out filler))
    (java.util.Collections/shuffle ts rnd)
    (doseq [t ts] (.write out (int 120)) (.write out ^bytes t))
    (.toByteArray out)))

(defn cat-bytes [& parts]
  (let [out (ByteArrayOutputStream.)] (doseq [^bytes p parts] (.write out p)) (.toByteArray out)))

(defn mixture [n]
  ;; segments of text, random bytes, zero runs and repeats of earlier output
  (let [out (ByteArrayOutputStream.)]
    (while (< (.size out) n)
      (let [k (.nextInt rnd 5) len (+ 1 (.nextInt rnd (if (= k 1) 2000 30000)))]
        (case k
          0 (.write out ^bytes (text len))
          1 (.write out ^bytes (random len))
          2 (.write out (byte-array len))
          3 (let [b (.toByteArray out)]
              (when (pos? (alength b))
                (let [from (.nextInt rnd (alength b)) l (min len (- (alength b) from))]
                  (.write out b from l))))
          4 (.write out ^bytes (small-alphabet len (+ 2 (.nextInt rnd 20)))))))
    (Arrays/copyOf (.toByteArray out) (int n))))

(def inputs
  (concat
   ;; content-size field widths, literal header widths, parameter rows
   (for [n [7 8 9 63 64 65 100 255 256 1023 1024 1025 4095 4096 16383 16384 16385
            65791 65792 131071 131072 131073 262144 262145]]
     [(str "text-" n) (text n)])
   (for [k [2 3 5 9 17]] [(str "alphabet-" k) (small-alphabet 20000 k)])
   (for [k [2 3 4 6 8]] [(str "low-alphabet-" k) (low-alphabet 20000 k)])
   [["long-literals" (cat-bytes (text 2000) (random 70000) (text 2000) (text 30000))]
    ["long-match" (cat-bytes (text 5000) (byte-array 100000) (text 5000))]
    ["tokens-4x256-200k" (tokens 200000 256 4)]
    ["tokens-4x64-140k" (tokens 140000 64 4)]
    ["tokens-5x512-300k" (tokens 300000 512 5)]
    ["window-1.5m" (text 1500000)]
    ["tokens-4x4096-256k" (tokens 262144 4096 4)]
    ["rle-literals" (rle-literals)]
    ["letters-200k" (letters 200000)]
    ["random-20k" (random 20000)]
    ["zeros-300k" (byte-array 300000)]]
   (for [i (range 24)] [(str "mixture-" i) (mixture (+ 1000 (.nextInt rnd 450000)))])
   (for [^java.io.File f (sort (.listFiles (java.io.File. "test/compress-inputs")))
         :when (.endsWith (.getName f) ".raw")]
     [(subs (.getName f) 0 (- (count (.getName f)) 4))
      (java.nio.file.Files/readAllBytes (.toPath f))])))

(let [c (ZstdJavaCompressor.)
      dir (java.io.File. "test/compress-fixtures")]
  (.mkdirs dir)
  (doseq [[nm ^bytes b] inputs]
    (let [out (byte-array (.maxCompressedLength c (alength b)))
          n (.compress c b 0 (alength b) out 0 (alength out))]
      (java.nio.file.Files/write (.toPath (java.io.File. dir (str nm ".zst")))
                                 (Arrays/copyOf out n) (make-array java.nio.file.OpenOption 0))))
  (println "wrote" (count inputs) "fixtures"))
