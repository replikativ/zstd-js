;; Writes test/fixtures/*.zst: frames compressed by zstd-java (a different
;; encoder than the reference library the tests use as oracle), with checksums.
;; Inputs are synthetic and seeded, so the fixtures are reproducible:
;;
;;   clojure -Sdeps '{:deps {org.replikativ/zstd-java {:mvn/version "0.1.13"}}}' -M test/gen-fixtures.clj
(import '[org.replikativ.zstd ZstdJavaCompressor] '[java.util Arrays Random])

(def rnd (Random. 42))

(defn text [n]
  ;; EDN-like records, the shape of a serialized index node
  (let [sb (StringBuilder.)]
    (loop [i 0]
      (when (< (.length sb) n)
        (.append sb (str "{:db/id " (+ 1000 i) " :person/name \"name-" (.nextInt rnd 5000)
                         "\" :person/age " (.nextInt rnd 100) " :tx " (+ 536870912 (quot i 7)) "}\n"))
        (recur (inc i))))
    (Arrays/copyOf (.getBytes (.toString sb) "UTF-8") (int n))))

(defn binary [n]
  ;; little-endian structs: slowly growing ids, small enums, noisy floats
  (let [b (byte-array n)]
    (dotimes [i n]
      (aset b i (unchecked-byte (case (mod i 16)
                                  (0 1 2 3) (bit-shift-right (quot i 16) (* 8 (mod i 4)))
                                  (4 5) (mod (quot i 160) 7)
                                  (.nextInt rnd 256)))))
    b))

(defn random [n] (let [b (byte-array n)] (.nextBytes rnd b) b))

(defn far-repeat [n]
  ;; a random prefix repeated much later: offsets far beyond a block
  (let [p (random (quot n 3)), b (byte-array n)]
    (System/arraycopy p 0 b 0 (alength p))
    (System/arraycopy (text (quot n 3)) 0 b (alength p) (quot n 3))
    (System/arraycopy p 0 b (* 2 (quot n 3)) (- n (* 2 (quot n 3))))
    b))

(def inputs
  (concat
   (for [n [0 1 2 3 7 15 16 17 31 64]] [(str "tiny-" n) (text n)])
   (for [n [300 1500 6000 20000 70000 131072 131073 300000]] [(str "text-" n) (text n)])
   (for [n [4096 50000 200000]] [(str "binary-" n) (binary n)])
   (for [n [1000 140000]] [(str "random-" n) (random n)])
   (for [n [1 5000 400000]] [(str "zeros-" n) (byte-array n)])
   [["far-repeat-600000" (far-repeat 600000)]
    ["text-3000000" (text 3000000)]]))

(let [c (ZstdJavaCompressor.)]
  (doseq [[nm ^bytes b] inputs]
    (let [out (byte-array (.maxCompressedLength c (alength b)))
          n (.compress c b 0 (alength b) out 0 (alength out))]
      (java.nio.file.Files/write (.toPath (java.io.File. (str "test/fixtures/" nm ".zst")))
                                 (Arrays/copyOf out n) (make-array java.nio.file.OpenOption 0))))
  (println "wrote" (count inputs) "fixtures"))
