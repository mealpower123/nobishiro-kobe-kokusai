// のびしろノート（自分の記録を溜めて、成長につなげるノート）システム（Pages _worker.js / advanced mode）
// 定期的な InBody 測定会 × 測定のたびに立てる目標の記録。データは D1 バインディング `DB` に保存。
// テーブルは初回アクセス時に自動作成。
// 仕様の正: ~/workspace/tairyu_club/goal_sheet_design.md / model_template.md
// デザイン確定版: prototype/index_v12.html（柔らかいオレンジ #F2A65A、文字色チャコール #2B2622 1色、黒背景のみ白文字）
// 神戸国際専用版の配色（2026-12-04 本人確認・了承済み）：ボタン類はロゴのネイビー #13007D に変更し、
// オレンジは見出し帯のライン・ヘッダー下線・タイムライン等の差し色だけに残す。淡色の面はネイビー系の淡色に置換。
//
// 管理者パスワードはコードに平文で書かない:
//   - 初回アクセス時に /admin/setup で管理者を作成（PBKDF2 ハッシュを DB に保存）
//   - 任意で環境変数 ADMIN_PASSWORD が設定されていれば、その値でも管理者ログイン可能（DB に管理者がいない場合の予備）
//
// 登録モデル（個人単位の自己登録制）:
//   - ページ（アカウント）はチーム単位・名簿単位では作らない。選手本人が個人単位で自己登録する
//   - 登録はチームコードを知っている人だけができる（= mealpower のサポートチーム専用であることの担保）
//   - ログイン認証: ID = チームコード（チーム共通）／パスワード = 選手個人のパスワード
//     パスワードは登録時に「本人の電話番号（InBody の ID と同じ番号）」か「自分の好きな数字」
//     のどちらかを選ぶ。ログイン画面は「チームコード＋パスワード」の2欄だけ（電話番号の欄は置かない）
//   - 入り口は2つ: トップページ（/）のログイン欄に ID＋パスワードを入れる形と、
//     チーム専用URL（/t/<slug>）からチームコードで入室→パスワードで入る形。どちらも同じ認証になる
//   - 電話番号は登録時に本人が入力し、ソルト付きハッシュで保存する。平文は保存しない
//     （画面表示用に下4桁のみ別に保持し、マスク表示する）
//   - 同じパスワードの選手が複数いる場合は、パスワードの照合後に
//     名前を選んで本人を特定する
//   - 個人ページと入力フォームは、その選手本人のセッション（または管理者）のみアクセス可

const ADMIN_COOKIE = "ms_admin";
const TEAM_COOKIE = "ms_team";
const MEMBER_COOKIE = "ms_member";
const COACH_COOKIE = "ms_coach";
/* ログイン保存：セッションは180日保持し、Cookieにも同じ Max-Age を付ける（ブラウザを閉じても続く）。
   既存セッションの expires_at はそのまま（新規ログインから180日が適用される） */
const SESSION_DAYS = 180;
/* 例外（2026-11-10 ユーザー指示）：管理者セッションは「必ず毎回パスワード入力」のため保持しない。
   - Cookie は Max-Age なしのセッション Cookie にする（ブラウザを閉じたら消える）
   - サーバー側の有効期限も ADMIN_SESSION_HOURS 時間のみ（開いたまま放置しても再ログインが必要）
   - ADMIN_SESSION_EPOCH より前に発行された管理者セッションは無効扱いにし、仕様変更の時点で
     ログイン中だった管理者セッションも即時に失効させる。選手・指導者の180日保持は従来どおり */
const ADMIN_SESSION_HOURS = 4;
const ADMIN_SESSION_EPOCH = "2026-11-10T02:41:00.000Z";
const PBKDF2_ITERATIONS = 100000;

/* 目標は選択式ではなく自由入力が基本（2026-11-09 ユーザー指示）。
   2026-11-17 ユーザー指示で「身体の目標」「行動の目標」の2欄を1欄に統合した
   （入力欄は name="body_goal" の1つだけ。プレースホルダの例文はフォーム側に直接書く）。
   保存形式（互換性のため旧カラムを流用）:
   - 統合した目標の全文 → records.body_goal_type（body_goal_value は空、action_goals は空配列）
   - 過去の記録（身体＝body_goal_type／行動＝action_goals・action_free に分かれて保存）は、
     表示・CSVでは goalCombinedText で「／」でつないで1つの目標として見せる（データ移行はしない）
   2026-11-23 ユーザー指示で、目標の設定を測定の入力から分離した：
   - 測定の入力・編集フォームは測定値だけにし、目標欄と前回目標の振り返り欄は外した
     （編集保存でも目標まわりの列には触らない＝測定の編集で目標は変わらない）
   - 目標の設定・変更は独立テーブル goals への新規登録で行う（個人ページの
     「目標を設定・変更する」からいつでも。測定記録は触らない＝目標の変更で測定値は変わらない）。
     goals の列名は records の目標まわりとそろえ、goalCombinedText をそのまま流用する。
     goals.prev_rating／prev_effort は「その目標を設定した時点で、直前の目標について書いた振り返り」
     （records と同じ意味づけ）
   - 表示（ダッシュボードの現在の目標・履歴）は、records の目標と goals を作成日時で
     合流させた goalEvents を正とし、改修前の過去データもそのまま履歴に出る */
const RATING_LABELS = { 5: "とてもよくできた", 4: "よくできた", 3: "まあまあできた", 2: "あまりできなかった", 1: "できなかった" };

/* 疲労感の10段階（2026-11-17 に5段階で追加、2026-11-23 ユーザー決定で10段階へ変更）。
   向きは「数字が大きいほど疲労が強い」に統一する
   （ユーザーの指定。入力欄は数字だけのボタンにし、言葉の目安は 1・5・10 にだけ
   小さく添える形にした（FATIGUE_HINTS／PAIN_HINTS）。このラベルは表示側の併記用）。
   偶数の段階は旧5段階の言葉をそのまま引き継ぐ（旧データは2倍換算で移行するため、
   旧1＝元気→新2＝元気、旧2＝少し疲れている→新4、…と意味が一致する） */
const FATIGUE_LABELS = { 1: "とても元気", 2: "元気", 3: "まあまあ", 4: "少し疲れている", 5: "やや疲れている", 6: "疲れている", 7: "だいぶ疲れている", 8: "かなり疲れている", 9: "非常に疲れている", 10: "とても疲れている" };
/* 体の痛み（2026-11-17 追加、2026-11-23 に疲労感と同じく10段階へ変更）：数字が大きいほど痛みが強い向き。
   偶数の段階は旧5段階の言葉を引き継ぐ（旧2＝少し痛い→新4、旧3＝痛い→新6、旧4＝かなり痛い→新8、旧5＝とても痛い→新10） */
const PAIN_LABELS = { 1: "痛みなし", 2: "ほぼ痛みなし", 3: "わずかに痛い", 4: "少し痛い", 5: "やや痛い", 6: "痛い", 7: "だいぶ痛い", 8: "かなり痛い", 9: "非常に痛い", 10: "とても痛い" };
/* 入力フォームの目安（2026-11-23 本人指示）：数字ボタンに言葉を付けるのは 1・5・10 の
   3か所だけにする（全数字に付けると細かすぎて選びにくいため）。あくまで目安の表示で、
   保存される値や表示側の段階ラベル（FATIGUE_LABELS／PAIN_LABELS）とは別 */
const FATIGUE_HINTS = { 1: "元気", 5: "少し疲れている", 10: "とても疲れている" };
const PAIN_HINTS = { 1: "痛みなし", 5: "少し痛い", 10: "とても痛い" };


/* ================= ホーム画面追加（PWA） ================= 
   選手がスマホのホーム画面に追加して、アプリのように開けるようにするための
   manifest とアイコンの配信。Service Worker は入れない（キャッシュで古い画面が
   出る仕組みにせず、いつも最新が開く形を保つため）。
   アイコンは「オレンジ地に白の『の』＋上昇ライン」の PNG（192／512／180）を base64 で保持する */
const ICON_192_B64 =
  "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";
const ICON_512_B64 =
  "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";
const ICON_180_B64 =
  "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";

const APP_MANIFEST = {
  name: "のびしろノート",
  short_name: "のびしろノート",
  description: "成長期のアスリートのための、自分の記録を溜めていくノートです。測った記録と学んだことを書き溜めていくと、自分の変化が見えてきて、その積み重ねが成長の力になります。",
  lang: "ja",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#F8F8FB",
  theme_color: "#13007D",
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

/* Recovery Pro 商品写真（BASE公式ショップの単品ページのメイン画像と同一。白パウチ＋オレンジラベル）
   個人ページ下部の購入カード用に、720×720・JPEG画質82へ圧縮して base64 で保持し /img/recovery-pro.jpg で配信する */
const RECOVERY_PRO_JPG_B64 =
  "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" +
  "nfZ6Zh76SZ40itigAAAAAAAAAAAAAAAAAAAAAAAAAAAMnk/QpfkX10R8z29yleTb04s8628YW8efX0h5T1ZPJn1pPLt6cnmvTseT" +
  "f1EYtV1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf/EADAQ" +
  "AAEDAgQFBAEEAwEBAAAAAAABAgMEEgUQERMUIDEyUBUhMDNAFiM0QQYiJKBg/9oACAEBAAEFAv8AytKuhuNN1hvMN+M34ziGHEMO" +
  "IYb7DfYb7DiGHEMOIYcSw4lhxLDiWHEsOJacS04phxTDimHFNOKacUw4phxTTiWnEtOJacS04hDfQ3kN5DdN03TdN03DcN03jdEX" +
  "XxL3WNfIrjX21NeXU1/M1+FT+mroviKr6/HKh/QnTw9SmrNELWmifNoaZaFqlililililjjRfkT4dCzxMnS0tNs2jZNg2FNlTYU2" +
  "XGypsuNlxsuNlTYU2TZNk2TaNs2zaNs2jaNk2ENhDYQ2DYNg2UNlDaQ20LELELUNENEPY9jVC5pc3Tcb4mdFVm3KLTSqbM5tTm1O" +
  "bU5szG1MbUxtTGzMbMxszGzMbMxszGzMbMxszGzMbMpsymzKbEpsSmxIbMhsSGxIbEhsSGxIbDzYebDjh3HDuOHccOpwxw5w5wyH" +
  "DIcMhwzTYjQshQ/a8TL2n9XFxcXlyFyF6F5chehehebhehcXoXFyFyF6FyF6F6F6F6F6F6F6F5ehehehebhuG4Xm4bhuG6bpum4X" +
  "+Ll7bhJm6bkZewvYXMLoy+IujL2FzC+MujLo0NyE3IS+IvhLoS6I1iNYi6IuiL4i+IviL4i+MuYXxl8ZewvYXNL2F7S9puIbiF5e" +
  "XF5eXqbqmuvipew00S4uLi4uNTU1NT3Pc9z3Pc9z3Pc9z3Pc9z3Pc9z3Pc9z3Pc9z3P9jRxo40cWuLXlryx5tvNt5tPNmQ2ZDZkE" +
  "RRPEv922FjENphtNNtCxCxCxCxCxCxCxC1C1C0tLS0tLULULELS0tLTQtQtQtQ0NPnV2WniXdNRyjV8VqKvjH9ooiiKa+H1FXNRO" +
  "viJOy8uLi4uNTU18FqKvIiiidfESdmaKIpr4LUuNednd4h/aLmngtTX4FGd3iHdOTURTXk1L2m4w3oziITioDi6c4ymONpTjqU4+" +
  "kPUaM9Roz1KiPVKE9WoT1egPWKA9aw89aw8XG8PPXcOPX8PP1Dh5+osPP1Dh5+osPF/yHDymxejq5DXnUj7/ABC9FUc4uNckURRM" +
  "v8lrJaWhWV6lymqmvzamuWuWpqamoqiqUblSr59cou/xLh/KiiLl/lv8MpaDiIfSpOKmoUSJMKYiwYbq1lBAtTWU8NO5mFbyNoYE" +
  "jbhX/THRo+kkwiJq0NO2qqH4fFbWUUNO1MKgVYKGF1KlLCyNmHxunnoImRSYXG2p4JnqHBx+ozUCRNfBSU5T0cMlNO1Gy0Sa1hoa" +
  "c8Xd4l/c/mRwin+WfwzDauOKkdiNOtW6aGkpVqKSaeCtjc6ergdiNVIktRTViRUUU9PLSepxtqZKmnipnYs18tBO2mqOOlkmrayC" +
  "oT1f93j3MpIqtjoUxFjZXV6yQPxbVrsS/cTEtX+oqtItdDIR1kWxLa6TD0/789DQ0NM4uviZO5ye3M0/yv8Ah/iampqamprnh/8A" +
  "O+GHxUvevLpkhi9NHVQ+j0gmD0Z6RRnpNGek0Z6VRnpVGel0Z6ZRnplGem0Z6dSHp9IcBSHA0pwVKcHTHCU5wsBw8JsQmzEbUZtx" +
  "m3GbUZtRm1GRRxpJ8MPipe/LQ05EK7s+Stq300nq0qNdidQ1i4rN8rO/mXOHp4mbvFX/AG15q7s+Sowiaud+mKpW/pepc39MVBQ4" +
  "K+mZNHCxV01+Fvd8MXb4mfuJO64RxryV3Z8dO2ONrMVpHDcXpnC43Toeu02q4zErVVVX4k6pzplF2+JqOpL3CKIvJXfX8f8ATKeR" +
  "yN7XqipcjJofv+ROnwRdniajKXucINUQTKu+v5LURLGoWNLWmifKnTlUbkzs8TUdpN1dk0QTKu+vmldYymxJ0748SvHYi5JZ67ZS" +
  "OqSSGOVZEjkdIqTqs8lRty1FWkI2ZLJ6i2Cmrn1FTHiEsjkc97vfnb28qjcm9viZ+wmHZINEyrvq5qu10VLTMhRlJGjFpGOnlomz" +
  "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" +
  "ANl9VEp3xOZcenZXd8+Sha5HZg1R2V+1lP7WUftZT+1lA1WUDVZQ3VZQ3VZRHqspjWUxLK4VDSsi9vllH/BY/En0D8Sd1vxxH46y" +
  "t/pV/8QAPRAAAQIEAgcFBgUDBAMAAAAAAQACAxESMSEyEzAzQVBxkSAiUWGSBBA0QGCBI0JSc6FicsGCoKKxFIDh/9oACAEBAAY/" +
  "Av8Aat3V1mV1dXV9VvW9b1vW9b1vW9WKsVYqxVirFWKsVYqxVirKysrKysrKysrKytwqamfpn7/Tdlv+Yt9BXC3Lcty3K4Vwrhbl" +
  "uW5blcK4VwrhXV1mWZZlmWZZlmWZZlmWZZlmWZZlmWZZlmCzLOsyzLMsyzLMsxWZZ+E90yKz/wArCIr6+6urq6urrMsyzLMs6zLO" +
  "s6zrOs6zrOs6zrOs6zrOs6zlZirrElWKwbxu/wBFXIX5l+ZfmX5lZys5WcrOVnKzllcsrllcsr1lesr1aIrRFlesr1lesr1kesj1" +
  "s3rZvWyetm5bNy2TlsnLZOWxK2JWxK2K2K2K2IWyC2YWzasjVlasjeL291vdZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVl" +
  "ZW4bZWVlb/0JP00eIjhJ4iOEnWZh1WdvVbRnVbWH6ltofqW3hepfEQvWF8TB9YXxMH1hfFQfWvioPqXxUH1L4qD6l8VC6r4qF1Xx" +
  "UPqvioa+KYvimL4lq+I/hbY+lbR3pW0f6VtH+lbR3pW1d6Vo4UabvA4aocTbonUmI6klZ39Vc9Vc/NQJGR0g/wC+Owf3P8e4xXRm" +
  "w2g04hGAXiQbVX5LTQIumYDI4WTYcT2gNjvEw2SivjxCxsN1PdE1oT7TeVJaLqiHFL3AydMSkoL4UScN+Yn8qMaLHc2FVSyQxchD" +
  "MScNzK2uG9Pj1GbX0yTmNjPrDasW4IQ3EgS3Jj4b3lpfQahJPpHtBLd5HdQZVFqLapywTYrxGcSSPw0+PFMQQ6qWt3qDJxMKKJjx" +
  "WkbpGydTJ+9MaKtHI1IwcdE0VHkmwsTCdiOSjnEhoBYU2FGrrc2de4LSGFFiGojuJzQ1zQDZ11A/cb/3xQ6mD+5/j3FhjthPqniJ" +
  "p+M2PZQ56fBhRdK55nPwTPbHRi0tlOHLeor9O6A9zp+IKhxm5GymZXUR7bOM1HglxBdlTfZ47nMoMw4BQqQdDDbR5owIDnPqfUSR" +
  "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" +
  "NhaChCXX8fTosxqv5BybPe4w47qlCFwsfAhCrza8jJpdzEcgXQr/AOENMkmNufTG79GPbedVjcG9Vg995my/U+Nnzs2lcj6wSsJL" +
  "/hd//9oADAMBAAIAAwAAABDzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" +
  "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" +
  "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" +
  "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzDDjzjrb7LjHXTzH33zzDDDzzzzzzzzzzzzzzzzzzzzzzq1ILop9s" +
  "fJJjZq5IdZsRChBR67zzzzzzzzzzzzzzzzzzy785A2OvdGKl7oLLtLrKOTSCRqDzzzzzzzzzzzzzzzzzzzjfuu+acuYyvcOseOOM" +
  "cuMeUMcPzzzzzzzzzzzzzzzzzzzyX+8ONNNMPM+/8cdOzucfNPtovzzzzzzzzzzzzzzzzzzyxA4aJ4YbT5SZIrqp4pL65rxQCjzz" +
  "zzzzzzzzzzzzzzzzzya9uI7qKrYKo7YqLJb65SwTS1zzzzzzzzzzzzzzzzzzzywIqZrsxRj4rhrIpoqihDzl37Tzzzzzzzzzzzzz" +
  "zzzzzzzxZbJ79JBQDDwT4ajBBwjQX3eTzzzzzzzzzzzzzzzzzzzzwtWvr8h0hqLrjsIF2bjSQH0AlzzzzzzzzzzzzzzzzzzzzzvH" +
  "VqeWENt40TpsoVkPP0CyyjzzzzzzzzzzzzzzzzzzzzzfIJ7fre58DGZDZd9ahnKwAwDTzzzzzzzzzzzzzzzzzzzyN1HJOccrNjZk" +
  "yu9g5LmgwCjTzzzzzzzzzzzzzzzzzzzzysElLlBc/wDIi1QxXHnAt/4kOQc88888888888888888888T5SBRV9/RKk+XJ7kc70LE" +
  "wug888888888888888888888PB9pC2VF8YH9nBRElZRswAC4888888888888888888888r/kbc920tn7/Snb3G+FDkQCo8888888" +
  "88888888888888vPclxOsVZjJHnm0wp3UIcMND888888888888888888888+VIXXlwtlqBu12hjgpFcgYtt88888888888888888" +
  "88884mOsCyfkr9EoJKsm+7YKMxd+8888888888888888888888bONHZZeWO8gPXfFMcq2UdlW8888888888888888888888v3Tll" +
  "CFz+LIPrCNv279gRHe8888888888888888888888AjQlVRX5o9KYP7EiKg8XRnf8888888888888888888888srEt/ioSw/0O5Mb" +
  "xQBTAQlW8888888888888888888888vHaLcty0AkETlfEBpd5roJU8888888888888888888888/5ScUNko4I5n9xhbQY7ikK888" +
  "888888888888888888884kyX0r7Q8YowA48Rclj/AKpvPPPPPPPPPPPPPPPPPPPPPPPJ7I11ZonCIDRCKJDB9K1nfPPPPPPPPPPP" +
  "PPPPPPPPPPPPJIpCrNB9AABKEIAMArww6PPPPPPPPPPPPPPPPPPPPPPPPJ9urqYTVBAHSaLAPawMOHfPPPPPPPPPPPPPPPPPPPPP" +
  "PPPPPxRTsbfJGVaXQQ3cTjvPPPPPPPPPPPPPPPPPPPPPPPPPPPLDI5AJEBbXWYf/ADzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" +
  "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" +
  "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" +
  "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/8QAJBEAAwABBAIDAAMBAAAAAAAAAAERIRAgMUBBYTBRcXCA" +
  "oYH/2gAIAQMBAT8Q/qRCaQhCEIQhCE702Mz8M0fdpSlRUUpSjZSlLopS9ulKUpSlKylLrWZ0rKzOmTOj79LsulLsTKh/xmu3EcBC" +
  "x4K1YK4kzRWSxk8p6x5IG1ga8whTYnN4HGez6cdXz2rtKPMxeM9iPYj2o9iPYtuwC2IANZJu3vpaMpRuciawCsJKZYnVdGIfcHI1" +
  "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";

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function iconPngResponse(b64) {
  return new Response(b64ToBytes(b64), {
    headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
  });
}

function recoveryProJpgResponse() {
  return new Response(b64ToBytes(RECOVERY_PRO_JPG_B64), {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
  });
}

function manifestResponse() {
  return new Response(JSON.stringify(APP_MANIFEST), {
    headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

/* ================= プッシュ通知（Web Push。2026-12-04 本人指示で追加・神戸国際専用） =================
   指導者が選手へコメントを投稿したとき（個別コメント・全員への一斉コメントのどちらも）、
   その選手が個人ページで「通知を受け取る」を押して許可した端末へ Web Push を送る。
   - 文面は汎用文のみ（タイトル「のびしろノート」／本文「指導者からコメントが届きました」）。
     コメント本文は通知に含めない。タップすると本人の個人ページへ遷移する。
   - VAPID公開鍵はこの専用インスタンス専用のもの（下記定数。公開鍵は公開情報）。
     秘密鍵はコード・DB・GitHubのどこにも置かず、Pagesプロジェクトのシークレット
     VAPID_PRIVATE_JWK（EC P-256 の JWK を JSON 文字列にしたもの）から読む。
     シークレット未設定の環境では送信を静かにスキップする（コメント投稿は成功扱い）。
   - Service Worker はプッシュ受信に必要な最小限だけ（キャッシュ・オフライン機能なし）。
   - 購読は push_subscriptions に端末（endpoint）単位で保存し、登録・解除は
     選手本人のセッションでのみ可能。失効した購読（404/410）は送信時に掃除する */
const VAPID_PUBLIC_KEY = "BLSRq75maurhpOhnZr3GpVK_Ys-l1AnTH3l-23Q4Pywt0jTJ9k5YZlhZ33nVhk0P0iNFvkl56Rr7wmOcE8U_2GI";
const VAPID_SUBJECT = "https://nobishiro-kobe-kokusai.pages.dev/";

function b64urlToBytes(s) {
  const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* Service Worker 本体（push と notificationclick だけ。install/fetch は持たない＝
   キャッシュもオフライン動作もしない） */
const PUSH_SW_JS = [
  "self.addEventListener('push', function (event) {",
  "  var data = { title: 'のびしろノート', body: '指導者からコメントが届きました', url: '/' };",
  "  try {",
  "    if (event.data) {",
  "      var j = event.data.json();",
  "      if (j) { if (j.title) data.title = j.title; if (j.body) data.body = j.body; if (j.url) data.url = j.url; }",
  "    }",
  "  } catch (e) {}",
  "  event.waitUntil(self.registration.showNotification(data.title, { body: data.body, icon: '/icons/icon-192.png', data: { url: data.url } }));",
  "});",
  "self.addEventListener('notificationclick', function (event) {",
  "  event.notification.close();",
  "  var url = (event.notification.data && event.notification.data.url) || '/';",
  "  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {",
  "    for (var i = 0; i < list.length; i++) {",
  "      if ('focus' in list[i]) { try { list[i].navigate(url); } catch (e) {} return list[i].focus(); }",
  "    }",
  "    if (clients.openWindow) return clients.openWindow(url);",
  "  }));",
  "});",
  "",
].join("\n");

function pushSwResponse() {
  return new Response(PUSH_SW_JS, {
    headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

/* VAPID の JWT（ES256）を作る。秘密鍵はシークレット VAPID_PRIVATE_JWK から読む。
   未設定・形式不正のときは null を返し、呼び出し側は送信をスキップする */
async function vapidJwt(env, endpoint) {
  const raw = env.VAPID_PRIVATE_JWK;
  if (!raw) return null;
  let jwk = null;
  try { jwk = typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return null; }
  if (!jwk || !jwk.d || !jwk.x || !jwk.y) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const enc = new TextEncoder();
  const header = bytesToB64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = bytesToB64url(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: VAPID_SUBJECT,
  })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${bytesToB64url(new Uint8Array(sig))}`;
}

/* ペイロードの暗号化（aes128gcm。RFC 8291 / RFC 8188） */
async function webPushEncrypt(p256dh, auth, payloadStr) {
  const uaPublic = b64urlToBytes(p256dh);
  const authSecret = b64urlToBytes(auth);
  const asKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256));
  const enc = new TextEncoder();
  const hkdf = async (salt, ikm, info, len) => {
    const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
  };
  const ikmInfo = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(authSecret, ecdhSecret, ikmInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const plain = new Uint8Array([...enc.encode(payloadStr), 0x02]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plain));
  const head = new Uint8Array(16 + 4 + 1 + asPublic.length);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPublic.length;
  head.set(asPublic, 21);
  const body = new Uint8Array(head.length + cipher.length);
  body.set(head, 0);
  body.set(cipher, head.length);
  return body;
}

/* 1件の購読先へ送信する。戻り値は Push サービスの HTTP ステータス（送信を
   スキップしたときは null）。例外は呼び出し側で握りつぶす前提 */
async function sendWebPush(env, sub, payloadObj) {
  const jwt = await vapidJwt(env, sub.endpoint);
  if (!jwt) return null;
  const body = await webPushEncrypt(sub.p256dh, sub.auth, JSON.stringify(payloadObj));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Authorization": `vapid t=${jwt}, k=${VAPID_PUBLIC_KEY}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": "86400",
    },
    body,
  });
  return res.status;
}

/* 指導者コメントの通知送信本体。全体を try/catch で包み、失敗しても呼び出し側
   （コメント投稿）には一切影響させない。ペイロードは汎用文のみで、コメント本文は
   含めない。失効した購読（404/410）はその場で削除する */
async function notifyCoachCommentPush(env, team, memberIds) {
  try {
    if (!env.VAPID_PRIVATE_JWK) return;
    const ids = [...new Set((memberIds || []).map((n) => Number(n)).filter((n) => n > 0))];
    for (const mid of ids) {
      const res = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE member_id = ?").bind(mid).all();
      for (const sub of res.results || []) {
        try {
          const status = await sendWebPush(env, sub, {
            title: "のびしろノート",
            body: "指導者からコメントが届きました",
            url: `/t/${team.slug}/member/${mid}`,
          });
          if (status === 404 || status === 410) {
            await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run();
          }
        } catch (e) { /* 1件の失敗で残りを止めない */ }
      }
    }
  } catch (e) { /* 通知は付随処理。失敗してもコメント投稿は成功扱いにする */ }
}

/* コメント投稿後の通知予約。ctx があれば waitUntil に載せ、レスポンスを
   待たせない。ctx が無い環境でも fire-and-forget で投げ、例外は出さない */
function scheduleCoachCommentPush(ctx, env, team, memberIds) {
  try {
    const p = notifyCoachCommentPush(env, team, memberIds);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  } catch (e) { /* 通知は付随処理 */ }
}

/* 個人ページ（本人ビュー）に出すプッシュ通知の案内カード＋操作スクリプト。
   この端末の購読状態を見て「通知を受け取る／通知を解除する」を出し分ける。
   登録・解除の POST 先は本人のセッションでのみ受け付けるルート（handleTeam 側） */
function pushNoticeHtml(team, member) {
  const base = `/t/${esc(team.slug)}/member/${member.id}`;
  return `
    <div class="card" style="padding:12px 14px;margin-bottom:10px;">
      <p style="font-size:14px;font-weight:800;">プッシュ通知</p>
      <p class="note" style="margin-top:4px;">指導者のコメントが届いたら、この端末に通知します（端末ごとの設定です）。</p>
      <p class="note" style="margin-top:4px;">※iPhoneは「ホーム画面に追加」したアイコンから開いたときだけ通知が使えます。</p>
      <p style="margin-top:8px;">
        <button type="button" class="btn orange" id="push-enable" style="display:none;">通知を受け取る</button>
        <button type="button" class="btn" id="push-disable" style="display:none;">通知を解除する</button>
      </p>
      <p class="note" id="push-status" style="margin-top:6px;"></p>
    </div>
    <script>
    (function () {
      var PUBLIC_KEY = "${VAPID_PUBLIC_KEY}";
      var SUB_URL = "${base}/push-subscribe";
      var UNSUB_URL = "${base}/push-unsubscribe";
      var enableBtn = document.getElementById("push-enable");
      var disableBtn = document.getElementById("push-disable");
      var statusEl = document.getElementById("push-status");
      function setStatus(t) { if (statusEl) statusEl.textContent = t || ""; }
      function supported() { return ("serviceWorker" in navigator) && ("PushManager" in window) && ("Notification" in window); }
      function urlB64ToUint8Array(s) {
        var pad = "=".repeat((4 - (s.length % 4)) % 4);
        var b64 = (s + pad).replace(/-/g, "+").replace(/_/g, "/");
        var raw = atob(b64);
        var out = new Uint8Array(raw.length);
        for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
        return out;
      }
      function refresh() {
        if (!supported()) { setStatus("この端末・ブラウザではプッシュ通知を使えません。"); return; }
        navigator.serviceWorker.register("/sw.js").then(function (reg) {
          return reg.pushManager.getSubscription();
        }).then(function (sub) {
          if (sub) {
            enableBtn.style.display = "none";
            disableBtn.style.display = "";
            setStatus("この端末で通知を受け取っています。");
          } else {
            enableBtn.style.display = "";
            disableBtn.style.display = "none";
            setStatus("");
          }
        }).catch(function () { enableBtn.style.display = ""; });
      }
      if (enableBtn) enableBtn.addEventListener("click", function () {
        if (!supported()) { setStatus("この端末・ブラウザではプッシュ通知を使えません。"); return; }
        Notification.requestPermission().then(function (perm) {
          if (perm !== "granted") { setStatus("通知が許可されませんでした。端末・ブラウザの設定で通知を許可してください。"); return; }
          navigator.serviceWorker.register("/sw.js").then(function (reg) {
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(PUBLIC_KEY) });
          }).then(function (sub) {
            return fetch(SUB_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub) });
          }).then(function (res) {
            if (!res.ok) throw new Error("subscribe failed");
            refresh();
          }).catch(function () { setStatus("通知の設定に失敗しました。時間をおいて再度お試しください。"); });
        });
      });
      if (disableBtn) disableBtn.addEventListener("click", function () {
        navigator.serviceWorker.register("/sw.js").then(function (reg) {
          return reg.pushManager.getSubscription();
        }).then(function (sub) {
          if (!sub) { refresh(); return null; }
          var endpoint = sub.endpoint;
          return fetch(UNSUB_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: endpoint }) })
            .then(function () { return sub.unsubscribe(); });
        }).then(function () { refresh(); })
          .catch(function () { setStatus("通知の解除に失敗しました。時間をおいて再度お試しください。"); });
      });
      refresh();
    })();
    </script>`;
}

/* 説明文の出し方（2026-12-04 本人指示「説明の部分はできるだけインフォマークつけて短く」）：
   長い説明は画面に常時出さず、このℹマーク付きの短い補足（details/summary。タップで
   開く）にまとめる。既存の「計算の内訳・方法」と同じ見た目・仕組みで、JavaScript
   無効でも開閉できる。画面に残す説明は一文程度まで短くし、意味のある注意書きは
   短くしてでもこの中へ残す（消してしまわない） */
function infoDetails(title, inner) {
  return `<details style="margin-top:10px;">
        <summary style="cursor:pointer;font-size:13.5px;font-weight:700;"><span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--navy);color:#fff;font-size:13px;font-weight:800;vertical-align:-5px;margin-right:6px;">i</span>${title}</summary>
        ${inner}
      </details>`;
}

/* ================= ユーティリティ ================= */

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function nowIso() {
  return new Date().toISOString();
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const j = new Date(d.getTime() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${j.getUTCFullYear()}/${p(j.getUTCMonth() + 1)}/${p(j.getUTCDate())}`;
}

function fmtMD(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const j = new Date(d.getTime() + 9 * 3600 * 1000);
  return `${j.getUTCMonth() + 1}/${j.getUTCDate()}`;
}

/* 令和のR表記（例：R8.11.12）。2026-11-23 本人指示「令和はR8表記でいいよ」。
   記録を指すラベルを「第N回」から測定日に置き換えた箇所と、その周辺の測定日表示で使う。
   月・日はゼロ埋めしない（本人の例「R8.11.23」に合わせる）。
   令和より前（2019年4月以前）の日付は対象外として、西暦表記（fmtDate）にフォールバックする */
function fmtDateR(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const j = new Date(d.getTime() + 9 * 3600 * 1000);
  const y = j.getUTCFullYear(), mo = j.getUTCMonth() + 1;
  if (y < 2019 || (y === 2019 && mo < 5)) return fmtDate(iso);
  return `R${y - 2018}.${mo}.${j.getUTCDate()}`;
}

/* 記録の並びの中で、同じ日付（JST）の記録が何件あるかを数える。
   日付だけでは区別できない場合に、回番号を併記するために使う */
function sameDateCounts(records) {
  const map = new Map();
  for (const r of records || []) {
    const k = jstDateKey(r.created_at);
    if (k) map.set(k, (map.get(k) || 0) + 1);
  }
  return map;
}

/* 記録を指し示すラベル：基本は測定日のR表記。同じ日の記録が複数あるときだけ、
   判別できるよう回番号を後ろに併記する（2026-11-23 本人指示で「第N回」から日付へ変更） */
function recordDateLabel(r, counts) {
  const p = recordDateParts(r, counts);
  return p.date + p.round;
}

/* ラベルを「日付」と「回番号」に分けて返す。グラフの横軸や推移表の列見出しのように
   横幅が限られる場所では、1行に並べると隣と重なって読めなくなるため、2段組で表示する
   （2026-11-26 本人指摘「日付がかぶってみにくい」で追加） */
function recordDateParts(r, counts) {
  const date = fmtDateR(r.created_at);
  const dup = counts && (counts.get(jstDateKey(r.created_at)) || 0) > 1;
  return { date, round: dup ? `（第${r.round}回）` : "" };
}

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmt1(v) {
  const n = num(v);
  return n === null ? "—" : n.toFixed(1);
}

/* 疲労感・体の痛みは整数（1〜10）で出す。小数にしない */
function fmtFatigue(v) {
  const n = num(v);
  return n === null ? "—" : String(Math.round(n));
}

function fmtDelta(cur, prev) {
  const a = num(cur), b = num(prev);
  if (a === null || b === null) return "—";
  const d = a - b;
  const s = d > 0 ? "+" : "";
  return `前回比 ${s}${d.toFixed(1)}`;
}

function stars(r) {
  const n = Number(r) || 0;
  if (n < 1 || n > 5) return "";
  return "★".repeat(n) + "☆".repeat(5 - n);
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* 指導者コードの自動発行：5桁の数字（先頭は0にしない）。推測されにくい乱数を使い、
   チームコードと一致する値が出たら再生成する（excludePlain=平文のチームコード、
   teamCodeHash=保存済みチームコードのハッシュのどちらか／両方で照合する） */
async function generateCoachCode(excludePlain = "", teamCodeHash = "") {
  const max = 90000; // 10000〜99999
  const limit = Math.floor(0xffffffff / max) * max; // 剰余の偏りを避けるための棄却サンプリング
  const buf = new Uint32Array(1);
  for (;;) {
    let v;
    do {
      crypto.getRandomValues(buf);
      v = buf[0];
    } while (v >= limit);
    const candidate = String(10000 + (v % max));
    if (excludePlain && candidate === String(excludePlain)) continue;
    if (teamCodeHash && (await sha256Hex(candidate)) === teamCodeHash) continue;
    return candidate;
  }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const salt = new Uint8Array(saltHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* 電話番号の正規化: 全角数字→半角、ハイフン・空白などを除去、+81 は先頭 0 に変換 */
function normalizePhone(raw) {
  let s = String(raw ?? "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  s = s.replace(/[^\d]/g, "");
  if (s.startsWith("81") && s.length >= 11) s = "0" + s.slice(2);
  return s;
}

function isValidPhone(normalized) {
  return /^\d{10,11}$/.test(normalized);
}

/* 電話番号はソルト付き SHA-256 で保存する（平文保存はしない。表示用に下4桁のみ別保持） */
async function hashPhone(normalizedPhone, saltHex) {
  return sha256Hex(`${saltHex}:${String(normalizedPhone)}`);
}

async function verifyPhone(normalizedPhone, member) {
  if (!member || !member.phone_hash) return false;
  const actual = await hashPhone(normalizedPhone, member.phone_salt || "");
  if (actual.length !== member.phone_hash.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ member.phone_hash.charCodeAt(i);
  return diff === 0;
}

/* 自分で決めるパスワード（好きな数字）の正規化: 全角数字→半角、数字以外は除去（電話番号と同じ流儀） */
function normalizePin(raw) {
  const s = String(raw ?? "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  return s.replace(/[^\d]/g, "");
}

/* 好きな数字は「数字のみ・4〜12桁」 */
function isValidPin(pin) {
  return /^\d{4,12}$/.test(pin);
}

/* 好きな数字も電話番号と同じくソルト付き SHA-256 で保存する（平文は保存しない） */
async function hashPin(pin, saltHex) {
  return sha256Hex(`${saltHex}:${String(pin)}`);
}

async function verifyPin(pin, member) {
  if (!member || !member.pw_hash) return false;
  const actual = await hashPin(pin, member.pw_salt || "");
  if (actual.length !== member.pw_hash.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ member.pw_hash.charCodeAt(i);
  return diff === 0;
}

/* その選手が「自分の好きな数字」をパスワードに設定しているか（未設定＝従来型：電話番号がパスワード） */
function hasCustomPin(member) {
  return !!(member && member.pw_hash);
}

/* ログイン判定（2026-11-10 ログイン画面の統一に伴い変更）：
   ログイン画面は「チームコード＋パスワード」の2欄だけにし、電話番号の欄は置かない。
   パスワードは選手ごとに1つで、登録時に選んだ「電話番号」か「自分の好きな数字」のどちらか。
   入力されたパスワードを、チーム内の全選手の（従来型は電話番号ハッシュ／カスタム型は
   好きな数字ハッシュ）と照合し、一致した選手を候補として返す。
   - 候補が1人ならそのままログイン
   - 同じパスワードの候補が複数いる場合は、認証を通過した候補だけの名前選択で本人を特定する
     （旧・共有電話番号の仕組みと同じ考え方。ログイン前に選手名は出さない）
   - 電話番号が未登録（リセット済み）の選手は候補に含めない（従来どおり、先に番号の再登録が必要） */
async function resolveLoginByPassword(env, teamId, passwordRaw) {
  const pinDigits = normalizePin(passwordRaw || "");
  if (!pinDigits) return { candidates: [] };
  const phoneDigits = normalizePhone(passwordRaw || "");
  const res = await env.DB.prepare("SELECT * FROM members WHERE team_id = ? AND COALESCE(active, 1) = 1 ORDER BY sort ASC, id ASC").bind(teamId).all();
  const candidates = [];
  for (const m of res.results || []) {
    if (!m.phone_hash) continue;
    if (hasCustomPin(m)) {
      if (await verifyPin(pinDigits, m)) candidates.push(m);
    } else if (await verifyPhone(phoneDigits, m)) {
      candidates.push(m);
    }
  }
  return { candidates };
}

async function verifyPassword(password, saltHex, expectedHex) {
  const actual = await hashPassword(password, saltHex);
  if (actual.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

function parseCookies(request) {
  const out = {};
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(name, token, sessionOnly = false) {
  /* sessionOnly のときは Max-Age を付けないセッション Cookie にする（管理者用：ブラウザを閉じたら消える） */
  if (sessionOnly) return `${name}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  const maxAge = SESSION_DAYS * 24 * 3600;
  return `${name}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function clearCookieHeader(name) {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function html(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...extraHeaders },
  });
}

function redirect(location, extraHeaders = {}) {
  return new Response(null, { status: 303, headers: { Location: location, ...extraHeaders } });
}

async function readForm(request) {
  const fd = await request.formData();
  return formFields(fd);
}

/* FormData から文字列フィールドだけを取り出す（ファイルは "" になる）。
   写真つきフォームでは、呼び出し側が formData を直接読んでファイルも扱うため、
   readForm と同じ変換を FormData 受け取りでも使えるように分けてある */
function formFields(fd) {
  const out = {};
  for (const [k, v] of fd.entries()) {
    const val = typeof v === "string" ? v : "";
    if (out[k] === undefined) out[k] = val;
    else if (Array.isArray(out[k])) out[k].push(val);
    else out[k] = [out[k], val];
  }
  return out;
}

function asArray(v) {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/* ================= スキーマ ================= */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    pw_salt TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    team_id INTEGER,
    member_id INTEGER,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    code_hash TEXT NOT NULL,
    coach_code_hash TEXT DEFAULT '',
    coach_code_plain TEXT DEFAULT '',
    team_type TEXT NOT NULL DEFAULT 'support',
    billing_cycle TEXT NOT NULL DEFAULT 'monthly',
    sport TEXT NOT NULL DEFAULT 'other',
    pal REAL NOT NULL DEFAULT 2.0,
    energy_basis TEXT NOT NULL DEFAULT 'current',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    phone_salt TEXT DEFAULT '',
    phone_hash TEXT DEFAULT '',
    phone_last4 TEXT DEFAULT '',
    pw_salt TEXT DEFAULT '',
    pw_hash TEXT DEFAULT '',
    pw_plain TEXT DEFAULT '',
    birthdate TEXT DEFAULT '',
    sex TEXT DEFAULT '',
    sport TEXT DEFAULT '',
    ideal_weight REAL,
    grade INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pending_logins (
    token TEXT PRIMARY KEY,
    team_id INTEGER NOT NULL,
    member_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    round INTEGER NOT NULL,
    weight REAL,
    height REAL,
    muscle REAL,
    fat_pct REAL,
    smr_pct REAL,
    ffmi REAL,
    sleep_hours REAL,
    fatigue INTEGER,
    prev_rating INTEGER,
    prev_effort TEXT DEFAULT '',
    body_goal_type TEXT DEFAULT '',
    body_goal_value TEXT DEFAULT '',
    action_goals TEXT DEFAULT '[]',
    action_free TEXT DEFAULT '',
    aspiration TEXT DEFAULT '',
    consult TEXT DEFAULT '',
    lecture_note TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (member_id, round)
  )`,
  /* トレーニング記録（測定回とは独立。日付つきで種目ごとに何件でも追加できる） */
  `CREATE TABLE IF NOT EXISTS training_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    item TEXT NOT NULL,
    log_date TEXT NOT NULL,
    value REAL NOT NULL,
    created_at TEXT NOT NULL
  )`,
  /* 選手が自分で追加したトレーニング種目（2026-11-10 ユーザー承認で追加）。
     その選手専用で、他の選手には出ない。記録は training_logs に item='custom:<id>' で保存する。
     ベストの向きは単位から自動判定する（時間系の単位＝小さい方がベスト、それ以外＝大きい方がベスト）。
     選手に方向を選ばせないのがユーザーの仕様（「そこは自然にしといたらいい」） */
  `CREATE TABLE IF NOT EXISTS training_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  /* コンディショニング記録（日々の独立記録。2026-11-17 ユーザー決定で測定記録から分離し、
     トレーニング記録と同じ「日々の記録」に一本化した）。
     選手本人が日付＋睡眠時間＋疲労感＋体の痛みで何件でも追加でき、自分の記録は編集・削除できる。
     睡眠時間・疲労感・体の痛みはどれか1つだけでもよい（全部空の登録は不可）。
     疲労感は1〜10で、数字が大きいほど疲労が強い向き（測定記録時代から統一。2026-11-23 に5段階から10段階へ変更し、既存データは2倍換算で移行済み）。
     体の痛み（pain）も1〜10で、数字が大きいほど痛みが強い向き（2026-11-17 追加）。
     痛い部位・メモ（pain_note）は体の痛みに紐づく自由記入欄（任意・100文字まで。2026-11-23 本人提案で追加） */
  `CREATE TABLE IF NOT EXISTS conditioning_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    log_date TEXT NOT NULL,
    sleep_hours REAL,
    fatigue INTEGER,
    pain INTEGER,
    pain_note TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT
  )`,
  /* のびしろメモ（独立メモ。測定回とは独立に、選手がいつでも日付つきで書き足せる。
     測定フォームの各回のメモ（records.lecture_note）とは別に持ち、表示側で合流させる） */
  `CREATE TABLE IF NOT EXISTS memos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    memo_date TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT
  )`,
  /* 指導者からの一言コメント（2026-11-14 ユーザー承認で追加）。
     指導者が選手の個人ページ（指導者ビュー）から、その選手宛てに短いコメントを残せる機能。
     書けるのはそのチームの指導者セッションだけ（選手本人・他選手・管理者は書けない。管理者は閲覧のみ）。
     選手は自分のページで読むだけ（返信機能なし）。1件500文字まで。
     broadcast 列（2026-11-29 追加）：指導者画面からの「全員への一斉送信」で書かれた
     コメントは 1 を立てる（選手ごとに1行ずつ複製して保存し、個人ページの表示は通常の
     コメントとまったく同じにする。管理画面のコメント一覧で一斉送信分と分かるための印） */
  `CREATE TABLE IF NOT EXISTS coach_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    broadcast INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT
  )`,
  /* 目標の独立記録（2026-11-23 ユーザー指示で測定入力から分離）。
     選手本人が測定とは別に、いつでも目標の設定・変更と直前の目標の振り返りを残せる。
     列名・意味は records の目標まわりとそろえる（body_goal_type＝統合した目標の全文、
     prev_rating／prev_effort＝この目標を設定した時点で書いた、直前の目標への振り返り）。
     表示は records の目標と作成日時で合流させ、最新のものを「現在の目標」とする */
  `CREATE TABLE IF NOT EXISTS goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    prev_rating INTEGER,
    prev_effort TEXT DEFAULT '',
    body_goal_type TEXT DEFAULT '',
    body_goal_value TEXT DEFAULT '',
    action_goals TEXT DEFAULT '[]',
    action_free TEXT DEFAULT '',
    aspiration TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  /* チーム共通の追加の測定項目（2026-11-27 本人指示「測定項目も増やせるようにしよか」→
     「チーム共通で追加できるようにする」で確定）。固定6項目（身長・体重・筋肉量・体脂肪率・
     骨格筋率・FFMI）と自動計算の除脂肪量だけでは足りない項目（内臓脂肪レベル・体水分量など）を、
     チームごとに指導者が追加できる。選手個人のカスタム種目（training_items）とは別物で、
     こちらはチーム全員に共通。管理（追加・編集・削除）は指導者画面から行い、
     並び順は登録順（id 昇順）で固定する。単位は空でもよい（レベル表示など単位のない項目もある） */
  `CREATE TABLE IF NOT EXISTS measure_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  /* 追加項目の記録値（測定記録1件×項目1つで1行）。固定項目のように records の列では
     持てないため、記録ごとの値テーブルに分ける。値が無い（未入力）の場合は行自体を作らない。
     項目を削除すると、その項目の値もすべて削除する（指導者画面の削除時に確認を必須とする） */
  `CREATE TABLE IF NOT EXISTS record_values (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    record_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL,
    value REAL NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (record_id, item_id)
  )`,
  /* 食事記録（2026-12-01 本人指示で叩き台として追加）。写真＋テキストだけの記録で、
     AI分析・栄養成分の計算はしない（成分分析は従来どおり保留。「記録」機能のみ）。
     区分は朝食・昼食・夕食・補食の4つ（meal_type は breakfast／lunch／dinner／snack）。
     選手本人が日付つきで何件でも追加でき、自分の記録は編集・削除できる。
     指導者ビュー・管理者ビューでは閲覧のみ */
  `CREATE TABLE IF NOT EXISTS meal_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    log_date TEXT NOT NULL,
    meal_type TEXT NOT NULL DEFAULT 'lunch',
    memo TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT
  )`,
  /* 食事記録の写真（1記録に1枚まで）。圧縮済みJPEG等のバイナリ（アップロード時に
     ブラウザ側で長辺1200px・JPEG化してから送る前提で、1枚あたり概ね数百KBに収まる）。
     保存先は 2026-12-03 に Cloudflare R2 へ移行：新規アップロードは R2 に保存し、
     D1 には R2 のキー（r2_key）だけを持つ。R2 バインディング（PHOTOS）が無い環境や
     移行前の写真は D1 の BLOB（data）にあり、配信ルートは両対応で読み分ける。
     保存期間は記録日から3か月（2026-12-03 本人確定）：過ぎた写真は実体を自動削除し、
     purged_at に印を残す（食事記録そのものは残す）。
     配信は必ず認証付きルート経由にし、本人・自チーム指導者・運営だけが見られる */
  `CREATE TABLE IF NOT EXISTS meal_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meal_log_id INTEGER NOT NULL,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    mime TEXT NOT NULL DEFAULT 'image/jpeg',
    size INTEGER NOT NULL DEFAULT 0,
    data BLOB,
    created_at TEXT NOT NULL
  )`,
  /* プロフィールの顔写真（1選手に1枚まで。2026-12-03 本人追加指示）。
     保存先は食事写真と同じ流儀（R2 バインディングがあれば R2、無ければ D1 の BLOB）だが、
     食事写真と違い、保存期間による自動削除（3か月）の対象にはしない
     （プロフィール写真として残り続ける）。配信は必ず認証付きルート
     （/t/:slug/member/:id/photo）経由とし、本人・自チーム指導者・運営だけが見られる */
  `CREATE TABLE IF NOT EXISTS profile_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL UNIQUE,
    mime TEXT NOT NULL DEFAULT 'image/jpeg',
    size INTEGER NOT NULL DEFAULT 0,
    data BLOB,
    r2_key TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT
  )`,
  /* 1日の合計摂取カロリー（2026-12-03 本人確認・了承済みで追加。神戸国際の指導者からの
     要望）。食事ごとに分けたカロリー欄は作らず、選手が朝・昼・夕・補食をひっくるめた
     その日1日分の合計を自分で計算して、日ごとに1つだけ入力する形。選手×日付で1つの値
     （UNIQUE(member_id, log_date)）。食事記録（meal_logs）とは独立した日単位の値で、
     食事記録が無い日にも入力できる。写真の3か月自動削除の対象ではない（記録として残る） */
  `CREATE TABLE IF NOT EXISTS meal_calories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    log_date TEXT NOT NULL,
    calories INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    UNIQUE (member_id, log_date)
  )`,
  /* プッシュ通知の購読（2026-12-04 本人指示で追加・神戸国際専用）：選手が個人ページで
     「通知を受け取る」を押して許可した端末ごとに1行（endpoint が端末＝ブラウザの購読先）。
     登録・解除は選手本人のセッションでのみ可能。失効した購読（Push サービスから
     404/410 が返るもの）は送信時に削除する。VAPID秘密鍵はこのテーブルにもコードにも
     置かず、Pagesプロジェクトのシークレット（VAPID_PRIVATE_JWK）で持つ */
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT
  )`,
];

/* 既存DB（旧スキーマ）向けの列追加。すでにある場合は失敗するので握りつぶす */
const MIGRATIONS = [
  "ALTER TABLE teams ADD COLUMN coach_code_hash TEXT DEFAULT ''",
  /* 指導者コードの平文（管理画面で運営だけが確認するための保持用）。照合は従来どおりハッシュで行い、
     平文は管理者ログイン後のチーム詳細画面にだけ表示する。選手・指導者向け画面には一切出さない。
     ハッシュのみで設定された既存チームは平文が空で復元できないため、管理画面では「再発行してください」扱いにする */
  "ALTER TABLE teams ADD COLUMN coach_code_plain TEXT DEFAULT ''",
  /* チーム種別：'support'＝訪問サポートを受けるチーム（従来どおり）／'standalone'＝のびしろノート単体利用のチーム。
     既存チームは DEFAULT 'support' で安全に移行する（単体チームではサポートチーム特典のクーポンを出さない） */
  "ALTER TABLE teams ADD COLUMN team_type TEXT NOT NULL DEFAULT 'support'",
  /* 支払い区分：'monthly'＝月払い（既定）／'yearly'＝年払い（2026-11-10 追加）。
     契約の起算日はチーム作成日（created_at）で固定し、年払いチームは作成日＋1年を
     「次回更新の目安」として管理画面に表示する。実際の請求・入金はシステム外（手作業）で、
     ここは記録と表示だけを担う。既存チームは DEFAULT 'monthly' で安全に移行する */
  "ALTER TABLE teams ADD COLUMN billing_cycle TEXT NOT NULL DEFAULT 'monthly'",
  /* 競技と身体活動レベル（PAL）：2026-11-17 追加。JISS式で「目安の摂取カロリー」を出すため、
     チームごとに競技を持たせ、競技ごとの標準PALを初期値にする（管理画面で数値の微調整も可）。
     既存チームは DEFAULT で sport='other'（その他）・pal=2.0 となり、すぐに計算が表示される */
  "ALTER TABLE teams ADD COLUMN sport TEXT NOT NULL DEFAULT 'other'",
  "ALTER TABLE teams ADD COLUMN pal REAL NOT NULL DEFAULT 2.0",
  "ALTER TABLE sessions ADD COLUMN member_id INTEGER",
  "ALTER TABLE members ADD COLUMN phone_salt TEXT DEFAULT ''",
  "ALTER TABLE members ADD COLUMN phone_hash TEXT DEFAULT ''",
  "ALTER TABLE members ADD COLUMN phone_last4 TEXT DEFAULT ''",
  "ALTER TABLE members ADD COLUMN active INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE records ADD COLUMN lecture_note TEXT DEFAULT ''",
  /* 身長（cm）：2026-11-10 追加。成長期は毎回変わるため各回の記録として持つ。
     既存レコードは NULL のままで、表示側は「—」で崩れないようにする */
  "ALTER TABLE records ADD COLUMN height REAL",
  /* 睡眠時間（時間・小数可）：2026-11-16 追加。コンディショニングに必須の要素として、
     測定の記録の項目に加える（ユーザーの選択：日々の記録ではなく測定のたびに残す形）。
     ふだんの平均を任意入力とし、既存レコードは NULL のままで表示側は「—」にする */
  "ALTER TABLE records ADD COLUMN sleep_hours REAL",
  /* 疲労感（1〜5の5段階。数字が大きいほど疲労が強い向きに統一）：2026-11-17 追加。
     入力フォームに「コンディショニング」の枠を作り、睡眠時間と並べて入れるようにした。
     任意入力とし、既存レコードは NULL のままで表示側は「—」にする */
  "ALTER TABLE records ADD COLUMN fatigue INTEGER",
  /* 自分で決めるパスワード（好きな数字）：2026-11-10 追加。登録時に「電話番号をパスワードにする」
     か「自分の好きな数字（数字のみ4〜12桁）をパスワードにする」かを選べるようにする。
     pw_hash が空の選手は従来型（電話番号＝パスワード）。電話番号と同じくソルト付き SHA-256 で保存し、
     平文は保存しない。サポート／単体どちらのチームでも選択肢は出す（サポートは電話番号が基本の案内つき） */
  "ALTER TABLE members ADD COLUMN pw_salt TEXT DEFAULT ''",
  "ALTER TABLE members ADD COLUMN pw_hash TEXT DEFAULT ''",
  /* 好きな数字の確認用コピー：パスワードを忘れた選手に、指導者・監督が画面で確認して本人へ伝える
     運用にするため（ユーザー決定 2026-11-10。「リセットではなく見れるように」）、認証用ハッシュとは
     別に、指導者（自チームのみ）と運営の画面でのみ参照できる形で保持する。指導者コードの平文保持
     （coach_code_plain）と同じ運営上の割り切り。選手本人向けの画面・ログイン前の画面には絶対に出さない */
  "ALTER TABLE members ADD COLUMN pw_plain TEXT DEFAULT ''",
  /* プロフィール（生年月日・性別）：2026-11-17 追加。「目安の摂取カロリー」を JISS式と
     基礎代謝基準値方式の2方式の平均で出すために使う（方式Bは年齢・性別が必要）。
     新規登録では必須項目とし、既存の選手は個人ページのプロフィール編集から後付けできる。
     値は本人・自チーム指導者・運営だけが見られる（CSVには出さない） */
  "ALTER TABLE members ADD COLUMN birthdate TEXT DEFAULT ''",
  "ALTER TABLE members ADD COLUMN sex TEXT DEFAULT ''",
  /* 選手の競技（2026-11-17 追加）：選手がプロフィールで自分の競技を選べるようにする。
     競技が保存されている選手は「目安の摂取カロリー」の計算にその競技の標準PALを使い、
     未保存（空）の選手は従来どおりチーム設定（チームの競技・PAL）で計算する。
     任意項目で、未保存でも登録・利用はできる。プロフィール項目のため CSV には出さない */
  "ALTER TABLE members ADD COLUMN sport TEXT DEFAULT ''",
  /* 体の痛み（2026-11-17 追加）：コンディショニング記録に、疲労感と同じ尺度（数字が大きいほど
     痛みが強い）の「体の痛み」を追加する。指導者画面のアラート判定にも使う
     （判定条件は coachPage 側。2026-11-23 に10段階化とあわせて条件を変更） */
  "ALTER TABLE conditioning_logs ADD COLUMN pain INTEGER",
  /* 痛い部位・メモ（2026-11-23 本人提案で追加）：体の痛みに紐づく自由記入欄（任意・100文字まで）。
     選手が「右膝」「腰」のように痛い部位を書ける。既存の記録は空欄のままで問題ない。
     指導者一覧（選手一覧表）には列を足さず、アラート判定にも影響させない */
  "ALTER TABLE conditioning_logs ADD COLUMN pain_note TEXT DEFAULT ''",
  /* 一斉送信の印（2026-11-29 追加）：指導者画面からチーム全員へ同じコメントを一斉送信する
     機能で使う。既存のコメントは DEFAULT 0（個別コメント）として安全に移行する */
  "ALTER TABLE coach_comments ADD COLUMN broadcast INTEGER NOT NULL DEFAULT 0",
  /* エネルギー算出基準（2026-12-03 本人指示で追加）：個人ページの「目安の摂取カロリー」の
     算出基準をチームごとに管理画面から選べるようにする。'current'＝現行方式（JISS式と
     基礎代謝基準値方式の平均。既定）／'ideal'＝理想体重×70kcal。既存チームは DEFAULT
     'current' で安全に移行し、切り替えは管理画面での明示操作のときだけ行われる */
  "ALTER TABLE teams ADD COLUMN energy_basis TEXT NOT NULL DEFAULT 'current'",
  /* 理想体重（目標体重・kg）：2026-12-03 追加。選手本人がプロフィール設定で入れる任意項目で、
     算出基準が 'ideal' のチームでの「目安の摂取カロリー」（理想体重×70kcal）に使う。
     未設定は NULL。値は本人・自チーム指導者・運営だけが見られる（CSVには出さない） */
  "ALTER TABLE members ADD COLUMN ideal_weight REAL",
  /* 食事写真の R2 キー（2026-12-03 R2移行で追加）：新規アップロードは R2 に保存し、
     D1 にはキーだけを持つ。移行前の写真は data（BLOB）のままで、読み取りは両対応。
     R2 バインディング（PHOTOS）が無い環境では従来どおり data に保存する */
  "ALTER TABLE meal_photos ADD COLUMN r2_key TEXT DEFAULT ''",
  /* 食事写真の自動削除の印（2026-12-03 本人確定）：記録日から3か月を過ぎた写真は
     実体（R2オブジェクト／D1 BLOB）を自動削除し、その日時に purged_at を入れる。
     行自体は残し、一覧で「保存期間を過ぎて削除された」と分かるようにする */
  "ALTER TABLE meal_photos ADD COLUMN purged_at TEXT",
  /* 学年（2026-12-03 本人指示で追加）：選手のプロフィールに学年（1年／2年／3年）を
     持たせる。未設定は NULL。既存の選手は未設定のまま壊れない。指導者画面の
     選手一覧・CSV・個人ページのプロフィール表示に出し、管理画面では
     学年ごとの平均（チーム平均と同じ項目・計算方法）を出すために使う */
  "ALTER TABLE members ADD COLUMN grade INTEGER",
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  for (const sql of SCHEMA) await env.DB.prepare(sql).run();
  for (const sql of MIGRATIONS) {
    try { await env.DB.prepare(sql).run(); } catch (e) { /* 列が既にある場合は無視 */ }
  }
  await migrateConditioningFromRecords(env);
  await migrateConditioningScaleX2(env);
  schemaReady = true;
}

/* データ移行（2026-11-17）：コンディショニング（睡眠・疲労感）を測定記録から日々の独立記録
   （conditioning_logs）へ一本化するのに伴い、測定記録に保存されていた睡眠時間・疲労感を、
   その記録の日付（記録日時のJST日付）で conditioning_logs へ移す。
   データは失わない：records 側のカラムと値はそのまま残し、画面・CSVには出さなくなるだけ。
   冪等性：data_migrations に完了記録を残して二度目以降は走らせない。加えて、万一途中で
   失敗して再実行されても、同じ選手・同じ記録日時で移行済みの行は二重に作らないよう、
   1件ごとに存在チェックをしてから入れる */
async function migrateConditioningFromRecords(env) {
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS data_migrations (key TEXT PRIMARY KEY, applied_at TEXT NOT NULL)").run();
    const done = await env.DB.prepare("SELECT key FROM data_migrations WHERE key = ?").bind("conditioning_from_records_v1").first();
    if (done) return;
    const res = await env.DB.prepare(
      "SELECT * FROM records WHERE sleep_hours IS NOT NULL OR fatigue IS NOT NULL ORDER BY id ASC"
    ).all();
    for (const r of res.results || []) {
      const exists = await env.DB.prepare(
        "SELECT id FROM conditioning_logs WHERE member_id = ? AND created_at = ?"
      ).bind(r.member_id, r.created_at).first();
      if (exists) continue;
      const logDate = fmtDate(r.created_at).replaceAll("/", "-");
      await env.DB.prepare(
        "INSERT INTO conditioning_logs (team_id, member_id, log_date, sleep_hours, fatigue, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(r.team_id, r.member_id, logDate, r.sleep_hours ?? null, r.fatigue ?? null, r.created_at, r.created_at).run();
    }
    await env.DB.prepare("INSERT INTO data_migrations (key, applied_at) VALUES (?, ?)").bind("conditioning_from_records_v1", nowIso()).run();
  } catch (e) { /* 移行に失敗してもアプリ自体は止めない（次回アクセス時に再試行される） */ }
}

/* データ移行（2026-11-23）：疲労感・体の痛みを5段階から10段階へ変更するのに伴い、
   conditioning_logs の既存の値をすべて2倍にする（1→2、2→4、3→6、4→8、5→10）。
   本人決定「過去の記録は2倍に換算して移す」。
   冪等性：data_migrations に完了記録（conditioning_scale_x2_v1）を残して二度目以降は
   走らせない（再実行で再び2倍になることはない）。睡眠時間は対象外。
   migrateConditioningFromRecords の後に呼ぶこと（測定記録から移した旧値も換算対象に含めるため） */
async function migrateConditioningScaleX2(env) {
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS data_migrations (key TEXT PRIMARY KEY, applied_at TEXT NOT NULL)").run();
    const done = await env.DB.prepare("SELECT key FROM data_migrations WHERE key = ?").bind("conditioning_scale_x2_v1").first();
    if (done) return;
    await env.DB.prepare("UPDATE conditioning_logs SET fatigue = fatigue * 2 WHERE fatigue IS NOT NULL").run();
    await env.DB.prepare("UPDATE conditioning_logs SET pain = pain * 2 WHERE pain IS NOT NULL").run();
    await env.DB.prepare("INSERT INTO data_migrations (key, applied_at) VALUES (?, ?)").bind("conditioning_scale_x2_v1", nowIso()).run();
  } catch (e) { /* 移行に失敗してもアプリ自体は止めない（次回アクセス時に再試行される） */ }
}

/* ================= 認証 ================= */

async function createSession(env, kind, teamId, memberId = null) {
  const token = randomHex(32);
  /* 管理者だけは短命にする（「毎回パスワード入力」のため）。選手・指導者・チーム入室は180日 */
  const ttlMs = kind === "admin" ? ADMIN_SESSION_HOURS * 3600 * 1000 : SESSION_DAYS * 24 * 3600 * 1000;
  const expires = new Date(Date.now() + ttlMs).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token, kind, team_id, member_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(token, kind, teamId ?? null, memberId ?? null, nowIso(), expires).run();
  return token;
}

async function getMemberSession(env, request) {
  return getSession(env, request, MEMBER_COOKIE, "member");
}

/* 指導者ビューの可否: 管理者、またはそのチームの「指導者コード」で開始した指導者セッションのみ。
   選手も知っているチームコード（入室）や選手本人セッションでは、絶対に指導者ビューへ進めない。
   指導者コードはチームコードとは別にし、チームコードと同様にハッシュで保存する */
async function hasCoachAccess(env, request, team) {
  if (!team) return false;
  if (await isAdmin(env, request)) return true;
  const s = await getSession(env, request, COACH_COOKIE, "coach");
  return !!(s && Number(s.team_id) === Number(team.id));
}

/* 個人ページ・入力フォームへのアクセス可否:
   管理者は常に可。本人は「パスワードログインで、その選手として発行されたセッション」がある場合のみ可。
   チームコードのセッションだけでは個人ページは見られない（選手同士で見えないための要） */
async function memberAccess(env, request, team, member) {
  if (!member) return false;
  if (await isAdmin(env, request)) return true;
  if (Number(member.active ?? 1) === 0) return false;
  const s = await getMemberSession(env, request);
  return !!(s && Number(s.team_id) === Number(team.id) && Number(s.member_id) === Number(member.id));
}

async function getSession(env, request, cookieName, kind) {
  const token = parseCookies(request)[cookieName];
  if (!token) return null;
  const s = await env.DB.prepare("SELECT * FROM sessions WHERE token = ? AND kind = ?").bind(token, kind).first();
  if (!s) return null;
  if (s.expires_at < nowIso()) return null;
  if (kind === "admin" && s.created_at < ADMIN_SESSION_EPOCH) {
    /* 保持仕様の変更（2026-11-10）より前に発行された管理者セッションは失効させる */
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
    return null;
  }
  return s;
}

async function isAdmin(env, request) {
  return !!(await getSession(env, request, ADMIN_COOKIE, "admin"));
}

async function teamAccess(env, request, team) {
  if (await isAdmin(env, request)) return true;
  const s = await getSession(env, request, TEAM_COOKIE, "team");
  return !!(s && Number(s.team_id) === Number(team.id));
}

async function hasAdminAccount(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM admins").first();
  return row && row.c > 0;
}

async function getTeamBySlug(env, slug) {
  return env.DB.prepare("SELECT * FROM teams WHERE slug = ?").bind(slug).first();
}

async function getMember(env, teamId, memberId) {
  return env.DB.prepare("SELECT * FROM members WHERE id = ? AND team_id = ?").bind(memberId, teamId).first();
}

async function memberRecords(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM records WHERE member_id = ? ORDER BY round ASC").bind(memberId).all();
  return res.results || [];
}

/* 目標の独立記録（goals テーブル）。古い順に返す */
async function memberGoals(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM goals WHERE member_id = ? ORDER BY id ASC").bind(memberId).all();
  return res.results || [];
}

async function getRecord(env, memberId, recordId) {
  return env.DB.prepare("SELECT * FROM records WHERE id = ? AND member_id = ?").bind(recordId, memberId).first();
}

/* ===== チーム共通の追加の測定項目（measure_items／record_values） =====
   固定6項目＋除脂肪量（自動計算）とは別に、チームごとに指導者が項目を追加できる
   （2026-11-27 本人指示）。項目の管理は指導者画面から行い、選手は測定の入力フォームで
   固定項目と同じ「任意入力の数値欄」として入力する。表示は個人ページの推移表と
   グラフ切替、全記録CSVに固定項目と同じ並び（登録順）で出す */

/* そのチームの追加項目を登録順に返す */
async function teamMeasureItems(env, teamId) {
  const res = await env.DB.prepare("SELECT * FROM measure_items WHERE team_id = ? ORDER BY id ASC").bind(teamId).all();
  return res.results || [];
}

async function getMeasureItem(env, teamId, itemId) {
  return env.DB.prepare("SELECT * FROM measure_items WHERE id = ? AND team_id = ?").bind(itemId, teamId).first();
}

/* record_values の行群を Map（record_id → Map(item_id → value)）に組み立てる */
function valuesMapFromRows(rows) {
  const map = new Map();
  for (const v of rows || []) {
    const rid = Number(v.record_id);
    if (!map.has(rid)) map.set(rid, new Map());
    map.get(rid).set(Number(v.item_id), num(v.value));
  }
  return map;
}

/* 1選手分の追加項目の値（個人ページ・推移表・グラフ用） */
async function recordValuesMap(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM record_values WHERE member_id = ?").bind(memberId).all();
  return valuesMapFromRows(res.results);
}

/* チーム全員分の追加項目の値（全記録CSV用） */
async function teamRecordValuesMap(env, teamId) {
  const res = await env.DB.prepare("SELECT * FROM record_values WHERE team_id = ?").bind(teamId).all();
  return valuesMapFromRows(res.results);
}

/* 追加項目の入力検証：項目名（必須・30文字まで）と単位（任意・12文字まで）。
   固定項目と同じ名前や、同じチームの追加項目同士の同名は受け付けない
   （推移表・CSVで固定項目と見分けがつかなくなるため） */
const FIXED_MEASURE_LABELS = ["身長", "体重", "筋肉量", "体脂肪率", "除脂肪量", "骨格筋率", "FFMI"];
function parseMeasureItemForm(f, items, editingId = null) {
  const name = String(f.name || "").trim();
  const unit = String(f.unit || "").trim();
  if (!name) return { error: "項目名を入力してください。" };
  if (Array.from(name).length > 30) return { error: "項目名は30文字以内で入力してください。" };
  if (Array.from(unit).length > 12) return { error: "単位は12文字以内で入力してください。" };
  if (FIXED_MEASURE_LABELS.includes(name)) {
    return { error: `「${name}」は最初から用意されている項目です。そちらをお使いください。` };
  }
  if ((items || []).some((r) => String(r.name || "").trim() === name && Number(r.id) !== Number(editingId))) {
    return { error: "その項目はすでに追加されています。" };
  }
  return { name, unit };
}

/* 測定フォーム（新規・編集共通）に出す追加項目の入力欄。固定項目と同じ
   「3列の .row」形式で並べる。valuesByItem は Map(item_id → 値) で、編集時の
   初期値（数値または文字列）を入れる。値が無い項目は空欄で出す */
function measureItemInputsHtml(items, valuesByItem = null) {
  if (!items || !items.length) return "";
  const cell = (it) => {
    const v = valuesByItem ? valuesByItem.get(Number(it.id)) : null;
    const has = v !== null && v !== undefined && v !== "";
    return `<div><input name="mval_${it.id}" type="number" step="any" placeholder="${esc(it.name)}${it.unit ? ` ${esc(it.unit)}` : ""}"${has ? ` value="${esc(String(v))}"` : ""}></div>`;
  };
  let rows = "";
  for (let i = 0; i < items.length; i += 3) {
    rows += `<div class="row"${i ? ` style="margin-top:10px;"` : ""}>${items.slice(i, i + 3).map(cell).join("")}</div>`;
  }
  return `<label style="margin-top:14px;">追加の項目（チーム共通）</label>
      ${rows}`;
}

/* 測定の保存（新規・編集共通）：フォームの追加項目の値を record_values へ反映する。
   空欄の項目は行を消し（未記録）、値がある項目は入れ直す。固定項目と同じく全項目任意 */
async function saveRecordValues(env, team, memberId, recordId, f) {
  const items = await teamMeasureItems(env, team.id);
  for (const it of items) {
    const v = num(f[`mval_${it.id}`]);
    await env.DB.prepare("DELETE FROM record_values WHERE record_id = ? AND item_id = ?").bind(recordId, it.id).run();
    if (v !== null) {
      await env.DB.prepare(
        "INSERT INTO record_values (team_id, member_id, record_id, item_id, value, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(team.id, memberId, recordId, it.id, v, nowIso()).run();
    }
  }
}

function parseActionGoals(json) {
  try {
    const a = JSON.parse(json || "[]");
    return Array.isArray(a) ? a.filter((x) => typeof x === "string") : [];
  } catch (e) {
    return [];
  }
}

/* ================= 画面テンプレート ================= */

const CSS = `
:root{--orange:#F2A65A;--orange-deep:#DE8A3D;--orange-light:#F1F1F8;--orange-pale:#E7E7F2;--navy:#13007D;--navy-border:#C3C3DC;--black:#2B2622;--line:#E3E3EC;--bg:#FFFFFF;}
*{box-sizing:border-box;margin:0;padding:0;}
body{font-family:"Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif;background:var(--bg);color:#2B2622;line-height:1.6;}
.wrap{max-width:480px;margin:0 auto;padding:0 16px 48px;}
.wrap.wide{max-width:860px;}
header{background:#fff;color:#2B2622;padding:20px 20px 16px;border-bottom:3px solid var(--orange);margin:0 -16px 20px;}
header .brand{font-family:"Arial Black","Hiragino Kaku Gothic ProN",sans-serif;font-style:italic;font-weight:900;font-size:30px;letter-spacing:.02em;line-height:1.15;}
header p{font-size:13px;margin-top:4px;}
.badge{display:inline-block;background:var(--navy);color:#fff;font-size:11px;font-weight:800;padding:4px 12px;border-radius:4px;margin-bottom:10px;transform:skewX(-8deg);}
h2{font-size:17px;font-weight:900;margin:26px 0 10px;padding:7px 12px;background:linear-gradient(90deg,var(--orange) 0 10px,var(--orange-pale) 10px);clip-path:polygon(0 0,100% 0,calc(100% - 12px) 100%,0 100%);}
h2.sample{font-size:11px;font-weight:700;}
.card{background:#fff;border:1px solid var(--line);border-radius:8px;padding:18px;margin-bottom:14px;}
.card.dark{background:var(--black);color:#fff;border-color:var(--black);}
.card.dark.note{color:#fff;}
label{display:block;font-size:13px;font-weight:700;margin:14px 0 6px;}
label:first-child{margin-top:0;}
input,select,textarea{width:100%;border:1px solid #D2D2DC;border-radius:10px;padding:11px 12px;font-size:15px;background:#fff;font-family:inherit;color:#2B2622;}
.row{display:flex;gap:10px;}.row>div{flex:1;}
.chips{display:flex;flex-wrap:wrap;gap:8px;}
.chip{display:inline-block;border:1.5px solid var(--navy-border);background:var(--orange-light);font-size:13px;font-weight:700;padding:7px 12px;border-radius:999px;cursor:pointer;}
.chip input{width:auto;margin-right:4px;}
.chart-tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;}
.chart-tab{border:1.5px solid var(--navy-border);background:var(--orange-light);color:#2B2622;font-family:inherit;font-size:13px;font-weight:700;padding:7px 14px;border-radius:999px;cursor:pointer;}
.chart-tab.active{background:var(--navy);border-color:var(--navy);color:#fff;font-weight:800;}
.tchart-tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;}
.tchart-tab{border:1.5px solid var(--navy-border);background:var(--orange-light);color:#2B2622;font-family:inherit;font-size:13px;font-weight:700;padding:7px 14px;border-radius:999px;cursor:pointer;}
.tchart-tab.active{background:var(--navy);border-color:var(--navy);color:#fff;font-weight:800;}
.more-btn{display:block;width:100%;margin-top:12px;background:var(--orange-light);border:1.5px solid var(--navy-border);color:#2B2622;font-family:inherit;font-size:13.5px;font-weight:700;padding:10px 14px;border-radius:999px;cursor:pointer;}
.more-hidden{display:none !important;}
.btn{display:block;width:100%;background:var(--navy);color:#fff;text-align:center;font-weight:800;font-size:16px;padding:15px;border-radius:8px;margin-top:18px;border:none;cursor:pointer;text-decoration:none;}
.btn.orange{background:var(--navy);color:#fff;}
.note{font-size:12px;margin-top:8px;}
.error{background:#FDECEA;border:1px solid #E5A19B;border-radius:10px;padding:10px 12px;font-size:13.5px;margin-bottom:12px;}
.ok{background:var(--orange-light);border:1px solid var(--navy);border-radius:10px;padding:10px 12px;font-size:13.5px;margin-bottom:12px;font-weight:700;}
.num{font-size:24px;font-weight:900;}.num small{font-size:12px;font-weight:700;}
.grid3{display:flex;gap:10px;text-align:center;}.grid3>div{flex:1;background:#fff;border:1.5px solid var(--line);border-top:6px solid var(--navy);border-radius:6px;padding:12px 4px;}
.delta{font-weight:800;font-size:12px;}
table{width:100%;border-collapse:collapse;font-size:13px;}
th,td{padding:8px 5px;border-bottom:1px solid var(--line);text-align:right;}
th:first-child,td:first-child{text-align:left;}
th{font-size:11.5px;}
/* 推移表の列見出しは日付＋回番号の2段組（2026-11-26）。各段は折り返さない */
.th-date{white-space:nowrap;}
.th-sub{font-size:10px;font-weight:400;white-space:nowrap;}
table.left th,table.left td{text-align:left;}
.tl{position:relative;margin-left:8px;padding-left:20px;border-left:2px solid var(--orange);}
.tl-item{margin-bottom:18px;position:relative;}
.tl-item::before{content:"";position:absolute;left:-27px;top:5px;width:12px;height:12px;border-radius:50%;background:var(--orange);border:2px solid #fff;}
.tl-date{font-size:12px;font-weight:800;}
.goal-now{background:var(--orange-light);border:1.5px solid var(--navy);border-radius:12px;padding:14px;}
.stars{font-size:18px;letter-spacing:3px;}
.radio-line{display:flex;align-items:center;gap:8px;font-size:14px;padding:6px 0;}
.radio-line input{width:auto;}
/* コンディショニング入力の10段階ピッカー（2026-11-23 本人フィードバックで変更）：
   各数字に段階の言葉を付けると見づらいため、数字だけのボタンにし、言葉の目安は
   1・5・10 の3か所だけ、各数字の下に小さく添える */
.scale-opts{display:flex;flex-wrap:wrap;gap:6px;align-items:flex-start;}
.scale-opt{display:inline-flex;align-items:center;justify-content:center;min-width:42px;padding:8px 6px;margin:0;border:1.5px solid var(--navy-border);background:var(--orange-light);border-radius:10px;font-size:15px;font-weight:700;cursor:pointer;}
.scale-opt input{width:auto;margin:0 4px 0 0;padding:0;}
.scale-opt:has(input:checked){background:var(--navy);border-color:var(--navy);color:#fff;font-weight:800;}
.scale-item{display:inline-flex;flex-direction:column;align-items:center;gap:2px;}
.scale-word{font-size:10.5px;color:#767684;white-space:nowrap;}
a{color:#2B2622;}
footer{text-align:center;font-size:11.5px;margin-top:30px;}
.member-link{display:flex;justify-content:space-between;align-items:center;background:#fff;border:1px solid var(--line);border-radius:12px;padding:13px 15px;margin-bottom:10px;text-decoration:none;font-weight:700;}
.member-link span{font-size:12px;font-weight:700;background:var(--orange-light);border-radius:999px;padding:3px 10px;}
.bar{height:10px;background:#EEE;border-radius:99px;overflow:hidden;}.bar>i{display:block;height:100%;background:var(--orange);}
.tbl-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;}
table.coach-list{min-width:480px;font-size:12.5px;}
table.coach-list th,table.coach-list td{white-space:nowrap;padding:7px 6px;}
table.coach-list th:first-child,table.coach-list td:first-child{position:sticky;left:0;background:#fff;z-index:1;box-shadow:1px 0 0 var(--line);white-space:normal;min-width:92px;}
table.coach-list tr.avg-row td{font-weight:800;background:var(--orange-light);}
table.coach-list tr.avg-row td:first-child{background:var(--orange-light);}
/* チーム平均の直上に繰り返す見出し行（2026-12-03 本人指示）。先頭の見出しと同じ th の体裁で、
   上に区切り線だけ足して選手行との境目を分かりやすくする */
table.coach-list tr.avg-head th{border-top:2px solid var(--line);}
/* 指導者画面の名前検索（2026-12-03 本人確認・了承済み）：名前（の一部）を入れると
   自チームの候補選手が出て、選ぶとその選手のページへ行ける */
.member-search{margin:0 0 12px;}
.member-search label{display:block;font-size:13px;font-weight:800;margin-bottom:6px;}
.member-search input{width:100%;box-sizing:border-box;padding:11px 12px;font-size:16px;border:1.5px solid var(--line);border-radius:10px;background:#fff;}
.member-search-results{margin-top:8px;}
.member-search-results:empty{margin-top:0;}
.member-search-hit{display:block;background:var(--orange-light);border:1px solid var(--line);border-radius:10px;padding:11px 12px;margin-bottom:6px;font-weight:800;text-decoration:none;}
/* コンディショニングのアラート（指導者一覧のみ。2026-11-17 追加、2026-11-23 に条件変更）：
   最新の記録が条件A（疲労感と体の痛みの平均が8超）・条件C（どちらか一方が9超）に当たる欄と、
   睡眠が6時間未満の欄を赤系で色付けする（条件の定義は coachPage の condFlags） */
table.coach-list td.cell-alert{background:#FDECEA;color:#B3261E;font-weight:800;}
.alert-mark{color:#B3261E;font-weight:900;}
.attention-line{margin:0 0 10px;padding:10px 12px;border-radius:10px;background:#FDECEA;color:#B3261E;font-weight:800;font-size:14px;}
.coach-name{font-weight:800;text-decoration:none;border-bottom:2px solid var(--orange);}
.rec-meta{display:block;font-size:10.5px;font-weight:400;color:#767684;}
.rec-meta.not-yet{color:#B03A2E;font-weight:700;}
.guide-divider{display:flex;align-items:center;gap:12px;margin:46px 2px 16px;}
.guide-divider::before,.guide-divider::after{content:"";flex:1;border-top:2px solid var(--orange);}
.guide-divider span{background:var(--black);color:#fff;font-size:12.5px;font-weight:800;padding:6px 14px;border-radius:999px;letter-spacing:.04em;white-space:nowrap;}
.guide-zone{background:#F4F4F9;border:1px solid #E0E0EE;border-radius:16px;padding:20px 14px 4px;margin-bottom:8px;}
.guide-zone>h2:first-child{margin-top:0;}
.hero-note{text-align:center;margin:2px 0 0;}
.hero-note svg{width:min(215px,62vw);height:auto;display:inline-block;}
/* 個人ページのダッシュボード＋折りたたみセクション（2026-11-23 本人承認の見本v3を本番反映）。
   折りたたみは html.js のときだけ有効にし、JavaScript 無効時は全セクションが
   開いた状態で表示されるフォールバックにする（従来の方針どおり） */
html{scroll-behavior:smooth;}
.dash{margin-bottom:16px;}
.en{font-family:"Arial Black","Hiragino Kaku Gothic ProN",sans-serif;font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;font-weight:900;}
.dash-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:linear-gradient(90deg,var(--orange) 0 10px,var(--orange-pale) 10px);padding:9px 12px;clip-path:polygon(0 0,100% 0,calc(100% - 12px) 100%,0 100%);margin-bottom:14px;}
.dash-head .t{font-size:17px;font-weight:900;}
.dash-head .date{margin-left:auto;background:#fff;border:1.5px solid var(--navy);font-size:11.5px;font-weight:800;padding:2px 10px;border-radius:4px;transform:skewX(-8deg);}
.dash-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;text-align:center;}
.dash-stats>div{background:#fff;border:1.5px solid var(--line);border-top:6px solid var(--navy);border-radius:6px;padding:12px 4px;}
.dash-stats>div.hot{background:var(--orange-pale);}
.dash .btn{box-shadow:5px 5px 0 rgba(43,38,34,.85);}
.comment-chip{display:flex;gap:10px;align-items:flex-start;background:#F4F4FA;border:1.5px solid var(--navy);border-radius:12px;padding:10px 12px;margin-bottom:12px;text-decoration:none;color:#2B2622;}
.comment-chip .dot{flex:none;width:10px;height:10px;border-radius:50%;background:var(--navy);margin-top:6px;}
.comment-chip .t1{font-size:12px;font-weight:800;color:#2B2622;}
.comment-chip .t2{font-size:13px;font-weight:700;}
.dash-cal{background:var(--orange-light);border-radius:12px;padding:12px 14px;margin-top:12px;}
.dash-cal .dash-h{font-size:14.5px;font-weight:800;}
.goal-card{background:#fff;border:1.5px solid var(--line);border-left:8px solid var(--navy);border-radius:8px;padding:12px 14px;margin-top:10px;}
.goal-card .gt{font-size:14px;font-weight:800;color:#2B2622;}
.goal-card .gb{font-size:20px;font-weight:800;margin-top:4px;line-height:1.5;}
.acc{border:1.5px solid var(--line);border-radius:8px;background:#fff;margin-bottom:12px;overflow:hidden;}
.acc-head{width:100%;appearance:none;-webkit-appearance:none;border:none;background:#fff;font-family:inherit;color:#2B2622;display:flex;align-items:center;gap:10px;padding:14px 16px;cursor:pointer;text-align:left;}
.acc-head .slash{flex:none;width:16px;height:22px;background:var(--navy);clip-path:polygon(55% 0,100% 0,45% 100%,0 100%);}
.acc-head .ttl{font-size:16px;font-weight:800;flex:1;}
.acc-head .hint{font-size:11px;color:#5D5D68;white-space:nowrap;}
.acc-head .cnt{background:var(--orange-light);color:#2B2622;font-size:11px;font-weight:800;border-radius:999px;padding:1px 8px;white-space:nowrap;}
.acc-head .chev{font-size:15px;color:#2B2622;font-weight:900;transition:transform .2s;}
.acc.open .acc-head .chev{transform:rotate(180deg);}
.acc-body{border-top:1px solid var(--line);padding:16px;}
html.js .acc:not(.open) .acc-body{display:none;}
/* トップのヒーロー／個人ページの競技写真ヘッダー（2026-11-27 デザイン刷新・モックv6の本番実装）。
   文字色は全てチャコールに統一し、オレンジは帯・ライン・枠・ボタン地だけに使う */
.hero{position:relative;margin:0 -16px 22px;padding:26px 20px 26px;overflow:hidden;}
.hero .teamlogo{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:0 auto 20px;max-width:560px;box-shadow:0 2px 10px rgba(43,38,34,.08);text-align:center;}
.hero .teamlogo img{display:block;width:100%;height:auto;margin:0 auto;}
.hero .tag{display:inline-block;background:var(--navy);color:#fff;padding:6px 16px;transform:skewX(-10deg);}
.hero .tag span{display:inline-block;transform:skewX(10deg);font-weight:900;font-size:13px;letter-spacing:.1em;}
.hero .brand{font-family:"Arial Black","Hiragino Kaku Gothic ProN",sans-serif;font-style:italic;font-weight:900;font-size:50px;line-height:1.12;letter-spacing:.01em;margin-top:14px;}
.hero .en{margin-top:8px;}
.hero .lead{font-size:19px;font-weight:800;line-height:1.65;margin-top:16px;}
.hero .lead .u{background:linear-gradient(transparent 62%,#D5D5EE 62%);}
.hero .kw{display:flex;gap:16px;flex-wrap:wrap;margin-top:18px;}
.hero .kw .k .en{font-size:13px;letter-spacing:.06em;margin-top:0;}
.hero .kw .k .jp{font-size:12px;font-weight:700;margin-top:1px;}
/* 神戸国際専用版（2026-12-03 本人指示）：写真は使わず、ロゴだけの表示にする。
   当初はヒーローに競技写真の並び、個人ページに写真ヘッダーがあったが、野球写真が
   うまく反映されなかったため、一旦すべて外した（写真用のCSSもあわせて撤去済み） */
@media (max-width:520px){.hero .brand{font-size:41px;}}
/* 神戸国際専用：個人ページのチームロゴ（2026-12-03 本人指示）。白い角丸の面に入れ、
   名前の邪魔にならない大きさで、通常ヘッダーの下・本文の最初に目に入る位置に出す。
   写真ヘッダーは同日の追加指示で撤去し、ロゴだけの表示にした */
.plogo{background:#fff;border:1px solid var(--line);border-radius:14px;padding:10px 14px;margin:0 auto 18px;max-width:300px;box-shadow:0 2px 10px rgba(43,38,34,.08);text-align:center;}
.plogo img{display:block;width:100%;height:auto;margin:0 auto;}
`;

/* チーム種別まわり：'support' が従来形。'standalone'（単体）のチームでは
   サポートチーム特典（クーポン）を出さず、案内文も単体向けの表現に切り替える */
function isStandaloneTeam(team) { return !!team && team.team_type === "standalone"; }
function teamTypeLabel(team) { return isStandaloneTeam(team) ? "単体" : "サポート"; }
function teamBadge(team) { return isStandaloneTeam(team) ? "のびしろノート利用チーム専用" : "特典クーポン対象チーム専用"; }

/* 支払い区分まわり：'monthly' が月払い（既定）、'yearly' が年払い。
   契約の起算日はチーム作成日（created_at）で固定。年払いチームの「次回更新の目安」は
   作成日の暦日（JST）＋1年。うるう日（2/29）に作成した場合は翌年の2/28に寄せる */
function isYearlyBilling(team) { return !!team && team.billing_cycle === "yearly"; }
function billingCycleLabel(team) { return isYearlyBilling(team) ? "年払い" : "月払い"; }
function renewalGuideDate(team) {
  if (!team || !team.created_at) return "";
  const created = new Date(team.created_at);
  if (Number.isNaN(created.getTime())) return "";
  const j = new Date(created.getTime() + 9 * 3600 * 1000);
  const y = j.getUTCFullYear() + 1, m = j.getUTCMonth(), d = j.getUTCDate();
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const p = (n) => String(n).padStart(2, "0");
  return `${y}/${p(m + 1)}/${p(Math.min(d, lastDay))}`;
}

/* 競技と身体活動レベル（PAL）：「目安の摂取カロリー」（JISS式と基礎代謝方式の平均）を出すための設定（2026-11-17 追加）。
   競技ごとの標準PALは下表のとおり。チームのPALは管理画面で競技を選ぶと標準値が入り、
   数値だけを手入力で微調整することもできる（pal 列に保存された値が計算に使われる）。
   選手のプロフィールにも競技を持たせ（members.sport、2026-11-17 追加）、選手の競技が
   保存されている場合は、その競技の標準PALを計算に使う（calcPalInfo を参照） */
const SPORT_PALS = [
  { key: "baseball", label: "野球", pal: 2.0 },
  { key: "soccer", label: "サッカー", pal: 2.0 },
  { key: "basketball", label: "バスケットボール", pal: 2.0 },
  { key: "rugby", label: "ラグビー", pal: 2.0 },
  { key: "volleyball", label: "バレーボール", pal: 2.0 },
  { key: "endurance", label: "陸上長距離・駅伝", pal: 2.2 },
  { key: "swimming", label: "水泳", pal: 2.2 },
  { key: "judo", label: "柔道", pal: 2.0 },
  { key: "wrestling", label: "レスリング", pal: 2.0 },
  { key: "gymnastics", label: "体操・新体操", pal: 1.75 },
  { key: "other", label: "その他", pal: 2.0 },
];
/* 競技写真（/img/sport-<key>.jpg を静的アセットとして配信。2026-11-27 デザイン刷新で追加）。
   神戸国際専用版では野球部専用のため、2026-12-03 本人指示で配信対象を野球だけに絞った
   （野球以外の sport-*.jpg は img フォルダからも取り除き済みで、配信分岐でも 404 になる）。
   出典・ライセンスは system_readme.md のデザイン刷新の記録に記載 */
const SPORT_PHOTO_KEYS = ["baseball"];
function sportEntry(team) {
  const key = team && team.sport ? String(team.sport) : "other";
  return SPORT_PALS.find((s) => s.key === key) || SPORT_PALS[SPORT_PALS.length - 1];
}
function sportLabel(team) { return sportEntry(team).label; }
function teamPal(team) {
  const p = num(team && team.pal);
  return p !== null && p > 0 ? p : sportEntry(team).pal;
}
/* 選手がプロフィールで選んだ競技（2026-11-17 追加）。保存されていない（空・不正値）場合は null */
function memberSportEntry(member) {
  const key = member && member.sport ? String(member.sport) : "";
  if (!key) return null;
  return SPORT_PALS.find((s) => s.key === key) || null;
}
function memberSportLabel(member) {
  const e = memberSportEntry(member);
  return e ? e.label : "";
}
/* 目安の摂取カロリー計算に使うPALの決定（2026-11-17 ユーザー決定）：
   選手の競技が保存されていれば、その競技の標準PALを使う（選手側でのPAL数値の微調整は設けない）。
   未保存なら従来どおりチーム設定（チームの競技・PAL。管理画面での手入力微調整を含む）を使う */
function calcPalInfo(team, member) {
  const me = memberSportEntry(member);
  if (me) return { pal: me.pal, label: me.label, fromMember: true };
  return { pal: teamPal(team), label: sportLabel(team), fromMember: false };
}
function fmtInt(v) {
  const n = num(v);
  return n === null ? "—" : Math.round(n).toLocaleString("ja-JP");
}
/* 除脂肪量（kg）＝体重×(1−体脂肪率/100)。DBには保存せず、表示時に自動計算する
   （2026-11-27 本人指示「体脂肪率がわかってたら除脂肪量も出るようにシステム化して」）。
   体重か体脂肪率のどちらかが欠けた記録では計算できないため null を返す */
function ffmOf(record) {
  const w = num(record && record.weight);
  const fat = num(record && record.fat_pct);
  if (w === null || fat === null) return null;
  return w * (1 - fat / 100);
}

/* 項目ごとの最新値（2026-12-01 本人指示。個人ページのダッシュボードで先行導入した
   方式を、指導者一覧・チーム平均・最新の一覧CSVにも統一した）。
   選手の記録配列（round 昇順・id 昇順）から、項目ごとに「値が入っている直近の
   記録」の値と、その記録（値の出どころ）を拾う。最新の回に体重だけ入力された
   選手でも、他の項目は値が入っている直近の回の値が出る。
   除脂肪量は、体重と体脂肪率の両方がそろった最新の回から計算する
   （ffmOf が null を返す回は飛ばす。ダッシュボードの方式A＝calcRecA と同じ考え方）。
   戻り値：{ height|weight|muscle|fat_pct|ffm|smr_pct|ffmi : { val, rec } }。
   その項目の値が全記録を通じて無い場合は { val: null, rec: null } */
const MEASURE_ITEM_KEYS = ["height", "weight", "muscle", "fat_pct", "smr_pct", "ffmi"];
function itemLatestFromRecs(recs) {
  const pick = (getVal) => {
    for (let i = recs.length - 1; i >= 0; i--) {
      const v = getVal(recs[i]);
      if (v !== null) return { val: v, rec: recs[i] };
    }
    return { val: null, rec: null };
  };
  const items = {};
  for (const key of MEASURE_ITEM_KEYS) items[key] = pick((r) => num(r[key]));
  items.ffm = pick((r) => ffmOf(r));
  return items;
}
/* チーム全員の記録配列（round 昇順・id 昇順）から、選手ID→itemLatestFromRecs の Map を作る */
function itemLatestByMember(allRecs) {
  const recsByMember = new Map();
  for (const r of allRecs) {
    const mid = Number(r.member_id);
    if (!recsByMember.has(mid)) recsByMember.set(mid, []);
    recsByMember.get(mid).push(r);
  }
  const out = new Map();
  for (const [mid, recs] of recsByMember) out.set(mid, itemLatestFromRecs(recs));
  return out;
}

/* JISS式：除脂肪量＝体重×(1−体脂肪率/100)、基礎代謝量＝除脂肪量×28.5kcal、
   目安の摂取カロリー＝基礎代謝量×PAL（表示は10kcal単位に丸める）。
   体重か体脂肪率が欠けた記録では計算できないため null を返す */
function jissCalc(record, pal) {
  const w = num(record && record.weight);
  const fat = num(record && record.fat_pct);
  if (w === null || fat === null) return null;
  const ffm = w * (1 - fat / 100);
  const bmr = ffm * 28.5;
  const kcalRaw = bmr * pal;
  const kcal = Math.round(kcalRaw / 10) * 10;
  return { ffm, bmr, kcalRaw, kcal, gainLow: kcal + 500, gainHigh: kcal + 1000 };
}

/* エネルギー算出基準（2026-12-03 本人指示）：「目安の摂取カロリー」の算出基準を
   チームごとに管理画面から選べるようにする。'current'＝現行方式（JISS式と基礎代謝
   基準値方式の平均）が既定で、'ideal'＝新方式「理想体重×70kcal」（係数70は固定）。
   既存チームは勝手に切り替えず、DBの既定値も 'current'。不正値・未設定は 'current'
   として扱う */
function energyBasisOf(team) {
  return team && String(team.energy_basis || "") === "ideal" ? "ideal" : "current";
}
function energyBasisLabel(team) {
  return energyBasisOf(team) === "ideal" ? "理想体重 × 70kcal" : "現行方式（JISS式と基礎代謝基準値方式の平均）";
}
/* 選手が設定した理想体重（目標体重・kg）。未設定（NULL・空）や範囲外の値は null を返す。
   妥当な範囲は 20〜200kg（プロフィール設定の保存時にも同じ範囲で検証する） */
function idealWeightOf(member) {
  const w = num(member && member.ideal_weight);
  if (w === null || w < 20 || w > 200) return null;
  return w;
}
/* 学年（2026-12-03 本人指示で追加）：1年／2年／3年のいずれかだけを有効とし、
   未設定（NULL・空）や範囲外の値は null（未設定）として扱う */
function gradeOf(member) {
  const g = num(member && member.grade);
  return g === 1 || g === 2 || g === 3 ? g : null;
}
/* フォーム入力から学年を読む：'1'〜'3' のときだけ数値、それ以外（未選択・不正値）は
   null（未設定）として保存する（学年は任意項目のため、エラーにはしない） */
function gradeFromInput(v) {
  const s = String(v ?? "").trim();
  return s === "1" || s === "2" || s === "3" ? Number(s) : null;
}
/* 学年セレクトの選択肢（登録・本人のプロフィール設定・指導者の選手情報編集で共用） */
function gradeOptionsHtml(current) {
  const cur = gradeOf({ grade: current });
  const opt = (v, label) => `<option value="${v}" ${cur === v ? "selected" : ""}>${label}</option>`;
  return `<option value="" ${cur === null ? "selected" : ""}>未設定</option>` + opt(1, "1年") + opt(2, "2年") + opt(3, "3年");
}
/* 神戸国際の名簿順ソート（2026-12-03 本人が名簿を送付し、内容確認のうえ了承済み。
   指導者画面の選手一覧の表示順と、名前検索の候補の並びはこの名簿順にする。
   従来のあいうえお順はこの名簿順に置き換えた）。
   照合は空白（半角・全角）を除いた名前で行う。名簿にない選手は対象外として、
   名簿の選手の後ろに今の並び（sort → id）で出す。同姓同名が複数いる場合も
   sort → id で安定させる。漢字の異なる別人は同一視しないのが原則だが、
   例外として下記 ROSTER_NAME_ALIASES の対応付け（本人が同一人物と回答した
   1件分だけ）は同一人物として名簿の位置に並べる。
   名簿は本人が送った順番のまま（64名）。登録名の表記が名簿と違う選手は名簿外の
   扱いになる */
const ROSTER_ORDER_NAMES = [
  "山内 敬太", "久門 駿", "山西 龍飛", "田村 琉維", "村上 涼亮", "赤司 海斗",
  "曽田 拓実", "高尾 昌斗", "角田 大瑚", "宇崎 聡将", "羽田 金太郎", "五味 龍清",
  "當間 康明", "彌永 悠星", "浪越 風地", "田村 遼季", "朝田 倖吉", "小泉 嵩",
  "宇田 啓人", "山野 大晟", "今井 誉", "角田 春馬", "小川 波琉樹", "細谷 颯汰",
  "鈴木 迅", "楠本 崇太", "上野 紘太郎", "山城 颯音", "宮城 柊成", "山本 大地",
  "中原 琥優", "村上 虎輝", "今林 佑誠", "坂元 玲王", "福正 瑞綺", "北野 智士",
  "前村 蓮", "石田 悠人", "西松 風奏", "海谷 蓮", "大久保 勇伸", "今岡 太一",
  "北田 聖弥", "島田 心絆", "菅本 翔大", "弘田 祐喜", "比嘉 奏心", "松本 煌汰",
  "堀 遥翔", "武藤 夏渚斗", "山口 侑大", "植村 元翔", "高木 瑛敬", "山本 晄",
  "米屋 晴翔", "山本 澪凰", "松木 琥汰朗", "美濃部 快斗", "袴田 幸次郎", "生田 渉眞",
  "岡田 悠慎", "金城 匡飛", "辻本 せいや", "古山 颯汰",
];
function normalizeMemberNameKey(name) {
  return String(name || "").replace(/\s+/g, "");
}
const ROSTER_ORDER_INDEX = (() => {
  const m = new Map();
  ROSTER_ORDER_NAMES.forEach((n, i) => {
    const k = normalizeMemberNameKey(n);
    if (!m.has(k)) m.set(k, i);
  });
  return m;
})();
/* 名簿と登録名の表記が違うが本人が同一人物と回答した分の対応付け（2026-12-03 本人回答）。
   登録名「田村 凌季」は名簿16番「田村 遼季」と同一人物のため、その位置に並べる。
   この1件分だけの例外で、他の選手の照合ルール（空白の吸収のみ・漢字違いは別人）は変えない。
   キー・値とも空白を除いた正規化済みの名前で持つ */
const ROSTER_NAME_ALIASES = new Map([
  [normalizeMemberNameKey("田村 凌季"), normalizeMemberNameKey("田村 遼季")],
]);
function rosterOrderIndexOf(name) {
  const k = normalizeMemberNameKey(name);
  const key = ROSTER_NAME_ALIASES.get(k) || k;
  return ROSTER_ORDER_INDEX.get(key);
}
function compareMembersByRosterOrder(a, b) {
  const ia = rosterOrderIndexOf(a && a.name);
  const ib = rosterOrderIndexOf(b && b.name);
  const ra = ia === undefined ? Number.MAX_SAFE_INTEGER : ia;
  const rb = ib === undefined ? Number.MAX_SAFE_INTEGER : ib;
  if (ra !== rb) return ra - rb;
  const sa = Number(a && a.sort) || 0, sb = Number(b && b.sort) || 0;
  if (sa !== sb) return sa - sb;
  return (Number(a && a.id) || 0) - (Number(b && b.id) || 0);
}
function sortMembersByRosterOrder(members) {
  return [...members].sort(compareMembersByRosterOrder);
}
/* 新方式の計算：目安の摂取カロリー ＝ 理想体重 × 70kcal（表示は現行方式とそろえて
   10kcal単位に丸める）。理想体重が未設定の選手は計算できないため null を返す */
function idealWeightCalc(member) {
  const iw = idealWeightOf(member);
  if (iw === null) return null;
  const kcalRaw = iw * 70;
  const kcal = Math.round(kcalRaw / 10) * 10;
  return { idealWeight: iw, kcalRaw, kcal, gainLow: kcal + 500, gainHigh: kcal + 1000 };
}

/* プロフィール（生年月日・性別）と基礎代謝基準値方式（2026-11-17 追加）。
   「目安の摂取カロリー」は、JISS式（方式A）と基礎代謝基準値方式（方式B）の平均で出す
   （ユーザー決定：JISS式だけだと低く出るため、2方式を足して2で割る mealpower独自の目安にする）。
   方式B：基礎代謝量＝基礎代謝基準値（年齢・性別、日本人の食事摂取基準2020年版）×体重、
   目安＝基礎代謝量×PAL。年齢は、その測定記録の日（JST）時点での年齢を使う */
const BMR_STD = [
  /* [最小年齢, 最大年齢, 男性, 女性] kcal/kg体重/日 */
  [1, 2, 61.0, 59.7], [3, 5, 54.8, 52.2], [6, 7, 44.3, 41.9], [8, 9, 40.8, 38.3],
  [10, 11, 37.4, 34.8], [12, 14, 31.0, 29.6], [15, 17, 27.0, 25.3], [18, 29, 23.7, 22.1],
  [30, 49, 22.5, 21.9], [50, 64, 21.8, 20.7], [65, 74, 21.6, 20.0], [75, 200, 20.7, 20.0],
];
function bmrStdCoef(age, sex) {
  if (age === null || age === undefined || !Number.isFinite(age)) return null;
  const row = BMR_STD.find((r) => age >= r[0] && age <= r[1]);
  if (!row) return null;
  if (sex === "male") return row[2];
  if (sex === "female") return row[3];
  return null;
}
function sexLabel(member) {
  if (!member) return "";
  if (member.sex === "male") return "男";
  if (member.sex === "female") return "女";
  return "";
}
function hasProfile(member) {
  return !!(member && member.birthdate && (member.sex === "male" || member.sex === "female"));
}
/* 生年月日（YYYY-MM-DD）の検証：実在する日付で、未来でなく、年齢が0〜100歳の範囲 */
function parseBirthdate(s) {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}
function isValidBirthdate(s) {
  const b = parseBirthdate(s);
  if (!b) return false;
  const age = ageOnJstDate(s, new Date());
  return age !== null && age >= 0 && age <= 100;
}
function fmtBirthdate(s) {
  const b = parseBirthdate(s);
  return b ? `${b.y}/${b.m}/${b.d}` : "";
}
/* ISO日時をJSTの暦日（年・月・日）に変換する */
function jstDateParts(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const j = new Date(d.getTime() + 9 * 3600 * 1000);
  return { y: j.getUTCFullYear(), m: j.getUTCMonth() + 1, d: j.getUTCDate() };
}
/* 生年月日から、指定した暦日（{y,m,d}）時点での満年齢を返す */
function ageOnDate(birthdate, parts) {
  const b = parseBirthdate(birthdate);
  if (!b || !parts) return null;
  let age = parts.y - b.y;
  if (parts.m < b.m || (parts.m === b.m && parts.d < b.d)) age -= 1;
  return age;
}
function ageOnJstDate(birthdate, dateObj) {
  const j = new Date(dateObj.getTime() + 9 * 3600 * 1000);
  return ageOnDate(birthdate, { y: j.getUTCFullYear(), m: j.getUTCMonth() + 1, d: j.getUTCDate() });
}
/* 記録の日時点での年齢（方式Bの年齢区分に使う） */
function ageAtRecord(birthdate, record) {
  if (!record || !record.created_at) return null;
  return ageOnDate(birthdate, jstDateParts(record.created_at));
}
/* 方式B（基礎代謝・基準値方式）：体重とプロフィール（生年月日・性別）が必要。
   そろわない場合は null を返す */
function stdBmrCalc(record, member, pal) {
  const w = num(record && record.weight);
  if (w === null || !hasProfile(member)) return null;
  const age = ageAtRecord(member.birthdate, record);
  const coef = bmrStdCoef(age, member.sex);
  if (coef === null) return null;
  const bmr = coef * w;
  const kcalRaw = bmr * pal;
  const kcal = Math.round(kcalRaw / 10) * 10;
  return { age, coef, bmr, kcalRaw, kcal, gainLow: kcal + 500, gainHigh: kcal + 1000 };
}

/* ================= 検索対策（SEO・2026-11-27） =================
   「のびしろノート」で検索したときにトップページが出るようにするための土台。
   公開ページはトップページのみ。チームページ・管理画面はログイン必須のため
   検索対象にしない（robots.txt で Disallow、応答ヘッダーでも noindex を付ける）。
   インデックス登録の申請（Google Search Console）は本人の Google アカウント
   操作が必要なため、サイト側でできる対策はここまで */
const SITE_URL = "https://mealpower-support.pages.dev";
const SEO_TITLE = "のびしろノート｜成長期アスリートの成長管理プログラム";
const SEO_DESCRIPTION = "のびしろノートは、成長期アスリートのための成長管理プログラムです。測定記録・目標と振り返り・コンディショニング・トレーニング記録をまとめて記録でき、指導者が確認・コメントできます。管理栄養士によるスポーツ栄養サポートにも対応しています。";

/* トップページ専用の head 追加分（description／canonical／OGP／構造化データ） */
function seoHeadExtra() {
  const ld = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${SITE_URL}/#website`,
        url: `${SITE_URL}/`,
        name: "のびしろノート",
        description: SEO_DESCRIPTION,
        inLanguage: "ja",
        publisher: { "@id": `${SITE_URL}/#organization` },
      },
      {
        "@type": "Organization",
        "@id": `${SITE_URL}/#organization`,
        name: "mealpower",
        url: "https://mealpower-hp.pages.dev/",
        logo: `${SITE_URL}/icons/icon-512.png`,
      },
    ],
  };
  return `
<meta name="description" content="${esc(SEO_DESCRIPTION)}">
<link rel="canonical" href="${SITE_URL}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="のびしろノート">
<meta property="og:title" content="${esc(SEO_TITLE)}">
<meta property="og:description" content="${esc(SEO_DESCRIPTION)}">
<meta property="og:url" content="${SITE_URL}/">
<meta property="og:image" content="${SITE_URL}/icons/icon-512.png">
<meta property="og:locale" content="ja_JP">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(SEO_TITLE)}">
<meta name="twitter:description" content="${esc(SEO_DESCRIPTION)}">
<meta name="twitter:image" content="${SITE_URL}/icons/icon-512.png">
<script type="application/ld+json">${JSON.stringify(ld)}</script>`;
}

function robotsTxtResponse() {
  const body = [
    "User-agent: *",
    "Allow: /",
    "Disallow: /admin/",
    "Disallow: /t/",
    "",
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    "",
  ].join("\n");
  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

function sitemapXmlResponse() {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE_URL}/</loc>
    <changefreq>monthly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`;
  return new Response(body, {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

/* ログイン必須ページ（チームページ・管理画面）の応答に noindex を付ける。
   ヘッダーを書き換えられない応答でも壊れないよう、失敗時はそのまま返す */
function withNoindex(res) {
  try { res.headers.set("X-Robots-Tag", "noindex, nofollow"); } catch (e) { /* そのまま返す */ }
  return res;
}

function layout({ title, headerSub, body, wide = false, badge = "", headerHtml = "", fullTitle = "", headExtra = "" }) {
return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#13007D">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="のびしろノート">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>${esc(fullTitle || `${title}｜のびしろノート`)}</title>${headExtra}
<style>${CSS}</style>
</head>
<body>
<div class="wrap${wide? " wide": ""}">
${headerHtml || `<header>
<div class="badge">${esc(badge || "成長期アスリートの記録ノート")}</div>
<div class="brand">のびしろノート</div>
<p>${esc(headerSub || "")}</p>
</header>`}
${body}
<footer><a href="/admin" style="color:inherit;text-decoration:none;">のびしろノート｜mealpower｜管理栄養士 上萩 環</a></footer>
</div>
${codeSaveScript()}
</body>
</html>`;
}

/* 個人ページの一番下に常設する購入・相談セクション（試作 v12 の確定コピー）
   クーポン（サポートチーム割）はサポートチームの特典なので、単体チーム（standalone）では
   コード枠・適用後価格の案内とも一切出さない。
   栄養相談プランも単体チームでは出さない（2026-11-10 ユーザー指示：単体チームは上萩以外の
   栄養士がサポートしている可能性があり、その選手に上萩の栄養相談を案内するのは不適切なため）。
   Recovery Pro の購入カードは両種別で従来どおり表示する
   購入カードには商品写真（自サイト配信の /img/recovery-pro.jpg）を表示する（2026-11-14 ユーザー指示） */
function purchaseSections(team) {
  const standalone = isStandaloneTeam(team);
  const rpCoupon = standalone ? "" : `
<div style="border:1.5px dashed #fff;border-radius:12px;padding:13px;margin-top:14px;text-align:center;">
<div style="font-weight:800;font-size:13px;">クーポン「サポートチーム割」</div>
<div style="font-weight:900;font-size:22px;margin:2px 0;">¥1,500 OFF</div>
<div style="font-size:13.5px;">コード：<b style="font-size:17px;letter-spacing:.08em;">7JTK5VS2</b></div>
<div style="font-size:12px;margin-top:4px;">BASEの決済画面でコードを入力すると適用されます</div>
</div>`;
  const consultCoupon = standalone ? "" : `
<div style="border:1.5px dashed #2B2622;border-radius:12px;padding:13px;margin-top:14px;text-align:center;">
<div style="font-weight:800;font-size:13px;">クーポン「サポートチーム割」は栄養相談にも使えます</div>
<div style="font-weight:900;font-size:20px;margin:2px 0;">¥1,500 OFF</div>
<div style="font-size:13.5px;">コード：<b style="font-size:16px;letter-spacing:.08em;">7JTK5VS2</b></div>
<div style="font-size:12px;margin-top:4px;">単発 ¥5,000 → ¥3,500／2回プラン ¥8,000 → ¥6,500（決済画面でコードを入力）</div>
</div>`;
return `
<div class="guide-divider"><span>ここからはご案内です</span></div>
<div class="guide-zone">
<h2>Recovery Pro 購入リンク</h2>
<div class="card dark">
<div class="badge" style="background:var(--orange);color:#2B2622;">mealpower</div>
<div style="font-weight:900;font-size:19px;margin-bottom:6px;">Recovery Pro</div>
<img src="/img/recovery-pro.jpg" alt="Recovery Pro 商品写真（500g）" loading="lazy" style="display:block;width:100%;max-width:300px;height:auto;margin:8px auto 12px;border-radius:12px;background:#fff;">
<p style="font-size:13.5px;">練習後のリカバリーをサポートする、管理栄養士 上萩が開発したリカバリーサプリメントです。グルタミン 5,040mg × クエン酸 4,200mg 配合（500g・約23食分）。</p>
<a href="https://mealpower.base.shop/items/122070353" style="display:block;background:var(--navy);color:#fff;text-align:center;font-weight:800;font-size:15.5px;padding:14px;border-radius:12px;margin-top:14px;text-decoration:none;">Recovery Proを購入する（¥4,980）</a>
<p style="font-size:12.5px;margin-top:12px;text-align:center;">
<a href="https://mealpower.base.shop/items/127798353" style="color:#fff;">2個セット</a>
</p>
<p class="note">購入は任意です。目標シートや測定のご利用に影響はありません。</p>${rpCoupon}
</div>

${standalone ? "" : `<h2 id="eiyou-soudan">栄養相談プラン</h2>
<div class="card">
<div style="font-weight:900;font-size:19px;margin-bottom:6px;">栄養相談（Zoom）</div>
<p style="font-size:13.5px;">管理栄養士 上萩 環による、Zoomでの栄養相談です。アスリートの方が中心ですが、それ以外の方もご相談いただけます。ご購入後、メールで日程を調整いたします。</p>
<div style="border:1px solid var(--line);border-radius:12px;padding:14px;margin-top:14px;">
<div style="font-weight:800;">栄養相談（Zoom 40分）</div>
<div style="font-size:14px;margin:2px 0 10px;">¥5,000</div>
<a href="https://mealpower.base.shop/items/165515804" style="display:block;background:var(--black);color:#fff;text-align:center;font-weight:800;font-size:15px;padding:13px;border-radius:12px;text-decoration:none;">このプランを申し込む</a>
</div>
<div style="border:1px solid var(--line);border-radius:12px;padding:14px;margin-top:12px;">
<div style="font-weight:800;">栄養相談（Zoom 40分×2回）</div>
<div style="font-size:14px;margin:2px 0 10px;">¥10,000 → 20%OFF ¥8,000</div>
<a href="https://mealpower.base.shop/items/165516030" style="display:block;background:var(--black);color:#fff;text-align:center;font-weight:800;font-size:15px;padding:13px;border-radius:12px;text-decoration:none;">このプランを申し込む</a>
</div>
${consultCoupon}
<p class="note">ご相談の中で、サプリメント等の購入をおすすめすることはございません。</p>
</div>`}
</div>`;
}

/* ================= 管理者 ================= */

function adminSetupPage(error = "") {
  const body = `
  <h2>管理者の初期設定</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">このシステムの管理者（運営）アカウントを作成します。パスワードは暗号化して保存され、後からこの画面は表示されなくなります。</p>
    <form method="POST" action="/admin/setup">
      <label>お名前</label>
      <input name="name" type="text" required placeholder="例：上萩 環">
      <label>パスワード（8文字以上）</label>
      <input name="password" type="password" required minlength="8" autocomplete="new-password">
      <button class="btn" type="submit">管理者を作成してログイン</button>
    </form>
  </div>`;
  return layout({ title: "管理者初期設定", headerSub: "運営専用", body });
}

function adminLoginPage(error = "") {
  const body = `
  <h2>管理者ログイン</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="/admin/login">
      <label>パスワード</label>
      <input name="password" type="password" required autocomplete="current-password">
      <button class="btn" type="submit">ログイン</button>
    </form>
  </div>`;
  return layout({ title: "管理者ログイン", headerSub: "運営専用", body });
}

async function adminHomePage(env, error = "", ok = "") {
  const teamsRes = await env.DB.prepare("SELECT * FROM teams ORDER BY id ASC").all();
  const teams = teamsRes.results || [];
  let rows = "";
  for (const t of teams) {
    const mc = await env.DB.prepare("SELECT COUNT(*) AS c FROM members WHERE team_id = ?").bind(t.id).first();
    const rc = await env.DB.prepare("SELECT COUNT(*) AS c FROM records WHERE team_id = ?").bind(t.id).first();
    rows += `<tr><td>${esc(t.name)}</td><td>${teamTypeLabel(t)}</td><td>/t/${esc(t.slug)}</td><td>${mc.c}名</td><td>${rc.c}件</td><td>${fmtDate(t.created_at)}</td><td>${billingCycleLabel(t)}</td><td>${isYearlyBilling(t) ? renewalGuideDate(t) : "―"}</td><td><a href="/admin/teams/${t.id}">管理</a> ／ <a href="/t/${esc(t.slug)}" target="_blank">チームページ</a> ／ <a href="/t/${esc(t.slug)}/coach" target="_blank">指導者画面</a></td></tr>`;
  }
  const body = `
  ${error ? `<div class="error">${esc(error)}</div>` : ""}
  ${ok ? `<div class="ok">${esc(ok)}</div>` : ""}
  <h2>チーム一覧</h2>
  <div class="card">
    ${teams.length ? `<table class="left"><tr><th>チーム名</th><th>種別</th><th>URL</th><th>選手</th><th>記録</th><th>作成日</th><th>支払い</th><th>更新目安</th><th></th></tr>${rows}</table><p class="note">作成日はチームを作成した日（契約の起算日）です。更新目安は、年払いのチームだけに「作成日から1年後の日付」を表示します（月払いのチームは「―」）。</p>` : `<p style="font-size:14px;">まだチームがありません。下のフォームから作成してください。</p>`}
  </div>
  <h2>チームを新規作成</h2>
  <div class="card">
    <p style="font-size:13.5px;">チームの作成と同時に、<b>選手用のチームコード</b>と<b>指導者専用の指導者コード</b>の両方を発行します。指導者コードは、システムが自動で発行する5桁の数字です（運営が考える必要はありません）。</p>
    <form method="POST" action="/admin/teams">
      <label>チーム名</label>
      <input name="name" type="text" required placeholder="例：太龍クラブ">
      <label>チーム種別</label>
      <label class="radio-line"><input type="radio" name="team_type" value="support" checked> サポート（訪問サポートを受けるチーム。個人ページにサポートチーム割クーポンを表示します）</label>
      <label class="radio-line"><input type="radio" name="team_type" value="standalone"> 単体（のびしろノートだけを使うチーム。クーポンは表示しません）</label>
      <label>スラッグ（URL用・英小文字とハイフン）</label>
      <input name="slug" type="text" required pattern="[a-z0-9\\-]{2,40}" placeholder="例：tairyu">
      <label>チームコード【選手用】（選手が入室に使う合言葉）</label>
      <input name="code" type="text" required minlength="4" placeholder="4文字以上">
      <button class="btn" type="submit">チームを作成（指導者コードを自動発行）</button>
    </form>
    <p class="note">両コードとも照合用に暗号化（ハッシュ）して保存します。チームコードは作成直後の確認画面でだけ確認できますので、その場で控えてチームへ案内してください。指導者コードは、各チームの管理画面でもあとから確認できます。指導者は「チームコード＋指導者コード」の両方を入力したときだけ、指導者画面と全選手の個人ページ（閲覧専用）を開けます。選手も知っているチームコードだけでは開けません。</p>
  </div>
  <h2>データのバックアップ</h2>
  <div class="card">
    <p style="font-size:13.5px;">全チーム・全選手・全記録（測定記録とトレーニング記録）を、1つの JSON ファイルでダウンロードします。各チームの作成日（契約の起算日）と支払い区分も含まれます。万一のときの控えとして、定期的に保存しておくことをおすすめします。ファイルには選手の電話番号そのものは含まれません（照合用のハッシュまで）が、指導者コードなどを含むため、保存先の取り扱いにはご注意ください。</p>
    <p><a class="btn" href="/admin/backup.json">全データバックアップをダウンロード</a></p>
  </div>
  <form method="POST" action="/admin/logout"><button class="btn" type="submit" style="background:#fff;color:#2B2622;border:1px solid var(--line);">ログアウト</button></form>`;
  return layout({ title: "管理画面", headerSub: "運営専用｜全チーム・全データ", body, wide: true });
}

/* チーム作成直後の確認画面。チームコードの平文が見られるのはこの画面だけ
   （保存はハッシュのみ）。指導者コードは管理画面のチーム詳細でも確認できる。
   運営がそのままチームへ案内を渡せる形にする */
function adminTeamCreatedPage(team, code, coachCode, origin) {
  const teamUrl = `${origin}/t/${team.slug}`;
  const body = `
  <p><a href="/admin">← チーム一覧に戻る</a></p>
  <h2>チームを作成しました</h2>
  <div class="ok">発行した両コードを確認できます。控えたら、この内容をチームへお渡しください（チームコードはハッシュで保存されるため、この画面でだけ確認できます。指導者コードは、各チームの管理画面でも確認できます）。</div>
  <div class="card">
    <p style="font-size:14.5px;">チーム名：<b>${esc(team.name)}</b></p>
    <p style="font-size:14.5px;">チーム種別：<b>${teamTypeLabel(team)}</b>${isStandaloneTeam(team) ? "（のびしろノート単体利用。個人ページにクーポンと栄養相談プランは表示されません）" : "（個人ページにサポートチーム割クーポンを表示します）"}</p>
    <p style="font-size:14.5px;">チームページURL：<a href="${esc(teamUrl)}" target="_blank">${esc(teamUrl)}</a></p>
    <div style="border:1.5px solid var(--navy);border-radius:12px;padding:14px;margin-top:14px;">
      <div style="font-weight:900;">チームコード【選手用】</div>
      <div style="font-size:22px;font-weight:900;letter-spacing:.06em;">${esc(code)}</div>
      <p class="note">選手へ案内するコードです。選手はこのコードで入室し、自分の電話番号でログインします。</p>
    </div>
    <div style="border:1.5px solid #2B2622;border-radius:12px;padding:14px;margin-top:12px;">
      <div style="font-weight:900;">指導者コード【指導者専用】</div>
      <div style="font-size:22px;font-weight:900;letter-spacing:.06em;">${esc(coachCode)}</div>
      <p class="note">システムが自動発行した5桁の数字です。指導者だけに渡してください（選手には教えません）。指導者は、チームコードとこの指導者コードの両方を入力すると、指導者画面と全選手の個人ページ（閲覧専用）が見られます。</p>
    </div>
    <p style="margin-top:14px;"><a href="/admin/teams/${team.id}">このチームの管理画面を開く</a></p>
  </div>`;
  return layout({ title: "チームを作成しました", headerSub: "運営専用", body });
}

/* 指導者コードの再発行（・未設定チームへの発行）直後の確認画面。
   新しいコードの平文をここで表示し、管理画面のチーム詳細でも確認できるように保持する */
function adminCoachCodeIssuedPage(team, coachCode) {
  const body = `
  <p><a href="/admin/teams/${team.id}">← ${esc(team.name)} の管理画面に戻る</a></p>
  <h2>指導者コードを発行しました</h2>
  <div class="ok">新しい指導者コードを確認できます。控えたら、指導者の方へお渡しください（このチームの管理画面でも、あとから確認できます）。</div>
  <div class="card">
    <p style="font-size:14.5px;">チーム名：<b>${esc(team.name)}</b></p>
    <div style="border:1.5px solid #2B2622;border-radius:12px;padding:14px;margin-top:14px;">
      <div style="font-weight:900;">新しい指導者コード【指導者専用】</div>
      <div style="font-size:22px;font-weight:900;letter-spacing:.06em;">${esc(coachCode)}</div>
      <p class="note">システムが自動発行した5桁の数字です。指導者は、チームコードとこの指導者コードの両方を入力して入ります。以前の指導者コードと、入っていた指導者のログインは使えなくなっています。</p>
    </div>
  </div>`;
  return layout({ title: "指導者コードを発行しました", headerSub: "運営専用", body });
}

/* 学年ごとの平均（2026-12-03 本人指示で追加。同日に本人が確認・了承した内容で
   正式な機能として専用ページ化）：管理画面のチーム詳細から入れる専用ページ
   /admin/teams/:id/grade-averages に、測定の全項目の一覧表で出す。
   項目と計算方法は指導者画面のチーム平均とまったく同じにする（各選手の
   項目ごとの最新値の平均。項目ごとに、値がある選手だけで平均する。
   睡眠・疲労感・体の痛みは最新のコンディショニング記録がある選手だけが対象）。
   対象は有効な選手のみ（指導者画面とそろえる）。対象人数はその学年の選手数
   （測定値がない選手も人数には含む）。学年が未設定の選手は「学年未設定」の
   行に分けて集計し、未設定の選手がいない場合はその行自体を出さない。
   選手がいない学年は「選手なし」と分かる形で出す。
   チーム詳細側には一覧表を出さず、専用ページへの案内カードだけを置く
   （二重表示にしない） */
const GRADE_AVG_GROUPS = [
  { key: 1, label: "1年" },
  { key: 2, label: "2年" },
  { key: 3, label: "3年" },
  { key: null, label: "学年未設定" },
];
const GRADE_AVG_ITEMS = [
  { key: "height", label: "身長", unit: "cm" },
  { key: "weight", label: "体重", unit: "kg" },
  { key: "muscle", label: "筋肉量", unit: "kg" },
  { key: "fat_pct", label: "体脂肪率", unit: "%" },
  { key: "ffm", label: "除脂肪量", unit: "kg" },
  { key: "smr_pct", label: "骨格筋率", unit: "%" },
  { key: "ffmi", label: "FFMI", unit: "" },
  { key: "sleep_hours", label: "睡眠", unit: "時間", cond: true },
  { key: "fatigue", label: "疲労感", unit: "", cond: true },
  { key: "pain", label: "体の痛み", unit: "", cond: true },
];

/* 学年ごとの平均の集計本体。戻り値は学年グループの配列
   （{ key, label, count, values: { 項目キー: 表示文字列 } }）。
   選手がいない学年（1〜3年）は count 0 で返し、学年未設定は選手がいる場合だけ含める */
async function gradeAveragesData(env, team) {
  const membersRes = await env.DB.prepare("SELECT * FROM members WHERE team_id = ? AND COALESCE(active, 1) = 1 ORDER BY sort ASC, id ASC").bind(team.id).all();
  const members = membersRes.results || [];
  const recsRes = await env.DB.prepare("SELECT * FROM records WHERE team_id = ? ORDER BY round ASC, id ASC").bind(team.id).all();
  const itemsByMember = itemLatestByMember(recsRes.results || []);
  const condRes = await env.DB.prepare("SELECT * FROM conditioning_logs WHERE team_id = ? ORDER BY log_date ASC, id ASC").bind(team.id).all();
  const latestCondByMember = new Map();
  for (const l of condRes.results || []) latestCondByMember.set(Number(l.member_id), l);
  const avgOf = (vals) => {
    const vs = vals.filter((v) => v !== null && v !== undefined);
    return vs.length ? (vs.reduce((a, b) => a + b, 0) / vs.length).toFixed(1) : "—";
  };
  const groups = [];
  for (const g of GRADE_AVG_GROUPS) {
    const gs = members.filter((m) => gradeOf(m) === g.key);
    if (!gs.length && g.key === null) continue;
    const values = {};
    for (const item of GRADE_AVG_ITEMS) {
      values[item.key] = avgOf(gs.map((m) => {
        if (item.cond) {
          const cl = latestCondByMember.get(Number(m.id));
          return cl ? num(cl[item.key]) : null;
        }
        const it = itemsByMember.get(Number(m.id));
        return it ? it[item.key].val : null;
      }));
    }
    groups.push({ key: g.key, label: g.label, count: gs.length, values });
  }
  return groups;
}

/* 学年ごとの平均の専用ページ（管理画面・管理者ログイン必須のルートからのみ呼ばれる） */
async function adminGradeAveragesPage(env, team) {
  const groups = await gradeAveragesData(env, team);
  const total = groups.reduce((a, g) => a + g.count, 0);
  const headCells = GRADE_AVG_ITEMS.map((it) => `<th>${it.label}${it.unit ? `<br><span style="font-size:11px;font-weight:400;">${it.unit}</span>` : ""}</th>`).join("");
  const rows = groups.map((g) => {
    if (!g.count) return `<tr><td style="font-weight:800;">${g.label}</td><td>0名</td><td colspan="${GRADE_AVG_ITEMS.length}">選手なし</td></tr>`;
    const cells = GRADE_AVG_ITEMS.map((it) => `<td>${g.values[it.key]}</td>`).join("");
    return `<tr><td style="font-weight:800;">${g.label}</td><td>${g.count}名</td>${cells}</tr>`;
  }).join("");
  const body = `
  <p><a href="/admin/teams/${team.id}">← ${esc(team.name)} の管理画面に戻る</a></p>
  <h2>学年ごとの平均</h2>
  <div class="card">
    <p style="font-size:14px;">チーム：<b>${esc(team.name)}</b>／対象人数：<b>${total}名</b>（有効な選手のみ）</p>
    <table><tr><th>学年</th><th>対象人数</th>${headCells}</tr>${rows}</table>
    <p class="note">指導者画面のチーム平均と同じ項目・同じ計算方法です（各選手の項目ごとの最新値の平均。項目ごとに、値がある選手だけで平均します。値が1つもない項目は「—」です）。睡眠・疲労感・体の痛みは、最新のコンディショニング記録がある選手だけが対象です（疲労感・体の痛みは1〜10で、数字が大きいほど疲れ・痛みが強い）。対象人数は、その学年の選手の人数です（測定値がない選手も人数には含みます）。</p>
    <p class="note">学年が未設定の選手は「学年未設定」として分けて集計します（未設定の選手がいない場合は、その行は出ません）。学年は、選手本人のプロフィール設定と、指導者画面の選手情報の編集で設定できます。</p>
  </div>`;
  return layout({ title: `${team.name} の学年ごとの平均`, headerSub: "運営専用", body, wide: true });
}

/* チーム詳細に置く、学年ごとの平均（専用ページ）への案内カード。
   一覧表そのものは専用ページだけに出し、ここには重ねて出さない */
function gradeAveragesLinkCardHtml(team) {
  return `
  <h2>学年ごとの平均</h2>
  <div class="card">
    <p style="font-size:14px;">学年ごと（1年／2年／3年／学年未設定）に分けた、測定の全項目の平均と対象人数を、専用ページの一覧表で確認できます。計算方法は、指導者画面のチーム平均と同じです（各選手の項目ごとの最新値の平均）。</p>
    <p style="margin-top:10px;"><a class="btn" href="/admin/teams/${team.id}/grade-averages">学年ごとの平均を見る</a></p>
  </div>`;
}

async function adminTeamPage(env, team, message = "") {
  const membersRes = await env.DB.prepare("SELECT * FROM members WHERE team_id = ? ORDER BY sort ASC, id ASC").bind(team.id).all();
  const members = membersRes.results || [];
  let memberRows = "";
  for (const m of members) {
    const rc = await env.DB.prepare("SELECT COUNT(*) AS c, MAX(round) AS mx FROM records WHERE member_id = ?").bind(m.id).first();
    /* 最新の記録は回番号ではなく測定日（R表記）で示す（2026-11-23 本人指示） */
    let latestRecDate = "";
    if (rc.c && rc.mx !== null && rc.mx !== undefined) {
      const lr = await env.DB.prepare("SELECT created_at FROM records WHERE member_id = ? AND round = ? ORDER BY id DESC LIMIT 1").bind(m.id, rc.mx).first();
      latestRecDate = lr ? lr.created_at : "";
    }
    const phoneState = m.phone_hash ? `登録済み（下4桁 ${esc(m.phone_last4 || "****")}）` : "未登録（リセット済み）";
    const pwState = hasCustomPin(m)
      ? `自分の好きな数字：<b>${esc(m.pw_plain || "")}</b>`
      : "電話番号がパスワードです";
    const activeState = Number(m.active ?? 1) === 0 ? "無効化中" : "有効";
    const profileState = hasProfile(m)
      ? `${esc(sexLabel(m))}・${ageOnJstDate(m.birthdate, new Date())}歳（生年月日：${esc(fmtBirthdate(m.birthdate))}）`
      : "プロフィール未登録（生年月日・性別）";
    const sportState = memberSportEntry(m) ? `競技：${esc(memberSportLabel(m))}` : "競技：未選択";
    const idealState = idealWeightOf(m) !== null ? `理想体重：${fmt1(idealWeightOf(m))}kg` : "理想体重：未設定";
    const gradeState = gradeOf(m) !== null ? `学年：${gradeOf(m)}年` : "学年：未設定";
    memberRows += `<tr><td>${esc(m.name)}<br><span style="font-size:12px;">${profileState}／${sportState}／${idealState}／${gradeState}</span></td><td>${rc.c}件${rc.c ? `（最新：${fmtDateR(latestRecDate)}）` : ""}</td><td>${phoneState}<br>パスワード：${pwState}</td><td>${activeState}</td><td style="white-space:nowrap;">
      <a href="/t/${esc(team.slug)}/member/${m.id}" target="_blank">個人ページ</a>
      <form method="POST" action="/admin/members/${m.id}/phone-reset" style="display:inline;" onsubmit="return confirm('電話番号をリセットします。本人が新しい電話番号を登録するまでログインできなくなります。よろしいですか？');"><button type="submit">電話番号リセット</button></form>
      <form method="POST" action="/admin/members/${m.id}/toggle-active" style="display:inline;"><button type="submit">${Number(m.active ?? 1) === 0 ? "有効化" : "無効化"}</button></form>
      <form method="POST" action="/admin/members/${m.id}/phone" style="margin-top:6px;"><input type="tel" name="phone" placeholder="新しい電話番号" style="width:150px;padding:5px 8px;font-size:13px;"> <button type="submit">電話番号を再登録</button></form>
    </td></tr>`;
  }
  const recRes = await env.DB.prepare(
    `SELECT r.*, m.name AS member_name FROM records r JOIN members m ON m.id = r.member_id
     WHERE r.team_id = ? ORDER BY r.round DESC, m.sort ASC, r.id ASC LIMIT 200`
  ).bind(team.id).all();
  const recs = recRes.results || [];
  let recRows = "";
  for (const r of recs) {
    recRows += `<tr><td style="white-space:nowrap;">${fmtDateR(r.created_at)}</td><td>${esc(r.member_name)}</td><td>${fmt1(r.height)}</td><td>${fmt1(r.weight)}</td><td>${fmt1(r.muscle)}</td><td>${fmt1(r.fat_pct)}</td><td>${fmt1(ffmOf(r))}</td><td>${fmt1(r.smr_pct)}</td><td>${fmt1(r.ffmi)}</td><td>${r.prev_rating ? esc(stars(r.prev_rating)) : ""}</td></tr>`;
  }
  /* 指導者からの一言コメント（運営は閲覧のみ。書いたのはそのチームの指導者） */
  const ccRes = await env.DB.prepare(
    `SELECT c.*, m.name AS member_name FROM coach_comments c JOIN members m ON m.id = c.member_id
     WHERE c.team_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 200`
  ).bind(team.id).all();
  const ccs = ccRes.results || [];
  let ccRows = "";
  for (const c of ccs) {
    ccRows += `<tr><td style="white-space:nowrap;">${esc(c.member_name)}</td><td style="white-space:nowrap;">${fmtDate(c.created_at)}${c.updated_at && c.updated_at !== c.created_at ? "（編集済み）" : ""}${Number(c.broadcast || 0) === 1 ? "（一斉送信）" : ""}</td><td>${esc(c.body)}</td></tr>`;
  }
  /* チーム共通の追加の測定項目（運営は一覧の確認のみ。操作は指導者画面から。2026-11-27） */
  const measureItems = await teamMeasureItems(env, team.id);
  /* 学年ごとの平均は専用ページ（/admin/teams/:id/grade-averages）で出す。
     チーム詳細には案内カードだけを置き、一覧表を二重に出さない */
  const gradeAvgHtml = gradeAveragesLinkCardHtml(team);
  const body = `
  <p><a href="/admin">← チーム一覧に戻る</a></p>
  <h2>${esc(team.name)}（/t/${esc(team.slug)}）</h2>
  ${message ? `<div class="ok">${esc(message)}</div>` : ""}
  <h2>チーム種別</h2>
  <div class="card">
    <p style="font-size:14px;">現在の種別：<b>${teamTypeLabel(team)}</b>${isStandaloneTeam(team) ? "（のびしろノート単体利用。個人ページにクーポンと栄養相談プランは表示されません）" : "（訪問サポートを受けるチーム。個人ページにサポートチーム割クーポンを表示します）"}</p>
    <form method="POST" action="/admin/teams/${team.id}/type">
      <label class="radio-line"><input type="radio" name="team_type" value="support" ${isStandaloneTeam(team) ? "" : "checked"}> サポート</label>
      <label class="radio-line"><input type="radio" name="team_type" value="standalone" ${isStandaloneTeam(team) ? "checked" : ""}> 単体</label>
      <button class="btn" type="submit">種別を変更する</button>
    </form>
    <p class="note">種別を「単体」にすると、そのチームの個人ページから、サポートチーム割クーポンと栄養相談プランが表示されなくなります。「サポート」に戻すと再び表示されます。</p>
  </div>
  <h2>契約・支払い区分</h2>
  <div class="card">
    <p style="font-size:14px;">チーム作成日（契約の起算日）：<b>${fmtDate(team.created_at)}</b></p>
    <p style="font-size:14px;">現在の支払い区分：<b>${billingCycleLabel(team)}</b></p>
    ${isYearlyBilling(team) ? `<p style="font-size:14px;">次回更新の目安：<b>${renewalGuideDate(team)}</b>（作成日から1年後）</p>` : ""}
    <form method="POST" action="/admin/teams/${team.id}/billing">
      <label class="radio-line"><input type="radio" name="billing_cycle" value="monthly" ${isYearlyBilling(team) ? "" : "checked"}> 月払い</label>
      <label class="radio-line"><input type="radio" name="billing_cycle" value="yearly" ${isYearlyBilling(team) ? "checked" : ""}> 年払い</label>
      <button class="btn" type="submit">支払い区分を変更する</button>
    </form>
    <p class="note">起算日はチーム作成日で固定です（変更はできません）。年払いにすると、この画面とチーム一覧に「次回更新の目安」（作成日＋1年）が表示されます。実際の請求・入金はシステムの外で行うため、ここでは区分の記録だけを行います。金額は「月額×10（2か月分お得）」の運用です。</p>
  </div>
  <h2>エネルギー算出基準（目安の摂取カロリー）</h2>
  <div class="card">
    <p style="font-size:14px;">現在の算出基準：<b>${esc(energyBasisLabel(team))}</b></p>
    <form method="POST" action="/admin/teams/${team.id}/energy">
      <label class="radio-line"><input type="radio" name="energy_basis" value="current" ${energyBasisOf(team) === "current" ? "checked" : ""}> 現行方式（JISS式と基礎代謝基準値方式の平均）</label>
      <label class="radio-line"><input type="radio" name="energy_basis" value="ideal" ${energyBasisOf(team) === "ideal" ? "checked" : ""}> 理想体重 × 70kcal（選手が設定した理想体重から計算）</label>
      <button class="btn" type="submit">算出基準を変更する</button>
    </form>
    <p class="note">個人ページの「目安の摂取カロリー」の計算方法を、チーム単位で切り替えます。「理想体重 × 70kcal」にすると、選手がプロフィール設定で入れた理想体重（目標体重）×70kcalで計算します（係数は固定です）。理想体重が未設定の選手には目安が表示されず、設定を促す表示になります。下の「競技・活動レベル」の設定は、現行方式のときだけ計算に使います。</p>
  </div>
  <h2>競技・活動レベル（目安の摂取カロリー）</h2>
  <div class="card">
    <p style="font-size:14px;">現在の設定：<b>${esc(sportLabel(team))}</b>／活動レベル（PAL）：<b>${teamPal(team)}</b></p>
    <form method="POST" action="/admin/teams/${team.id}/sport">
      <label>競技</label>
      <select name="sport" id="sport-select">
        ${SPORT_PALS.map((s) => `<option value="${s.key}" data-pal="${s.pal}" ${sportEntry(team).key === s.key ? "selected" : ""}>${esc(s.label)}（標準 ${s.pal}）</option>`).join("")}
      </select>
      <label>活動レベル（PAL）</label>
      <input type="number" name="pal" id="pal-input" step="0.05" min="1" max="3" value="${teamPal(team)}" style="width:120px;">
      <button class="btn" type="submit">競技・活動レベルを保存する</button>
    </form>
    <script>
      document.getElementById("sport-select").addEventListener("change", function () {
        var o = this.options[this.selectedIndex];
        if (o && o.dataset.pal) document.getElementById("pal-input").value = o.dataset.pal;
      });
    </script>
    <p class="note">個人ページの「目安の摂取カロリー」（JISS式と基礎代謝基準値方式の平均。どちらの方式にも活動レベルを掛けます）の計算に使う設定です。競技を選ぶと、その競技の標準の活動レベルが入ります。練習量に合わせて数値だけを微調整することもできます（例：同じ野球でも練習量が多いチームは 2.1 など）。エネルギー算出基準を「理想体重 × 70kcal」にしているチームでは、この設定は計算に使われません。</p>
  </div>
  <h2>追加の測定項目（チーム共通）</h2>
  <div class="card">
    ${measureItems.length ? `<table class="left"><tr><th>項目名</th><th>単位</th></tr>${measureItems.map((it) => `<tr><td>${esc(it.name)}</td><td>${esc(it.unit || "—")}</td></tr>`).join("")}</table>` : `<p style="font-size:14px;">追加の項目はありません。</p>`}
    <p class="note">固定の項目（身長・体重・筋肉量・体脂肪率・骨格筋率・FFMI）のほかに、チーム共通で追加された測定項目です。追加・編集・削除は指導者画面（指導者ログイン後）から行います。運営側では、ここで一覧の確認だけができます。</p>
  </div>
  <h2>指導者コード【指導者専用】</h2>
  <div class="card">
    ${team.coach_code_hash
      ? (team.coach_code_plain
        ? `<p style="font-size:14px;">現在の指導者コード（この管理画面でのみ確認できます）：</p>
    <div style="border:1.5px solid #2B2622;border-radius:12px;padding:12px 14px;">
      <div style="font-size:22px;font-weight:900;letter-spacing:.06em;">${esc(team.coach_code_plain)}</div>
    </div>`
        : `<p style="font-size:14px;">現在の状態：<b>設定済み</b></p>
    <p style="font-size:14px;">このチームの指導者コードは、ハッシュのみで保存された時期に設定されたため、ここでは確認できません。お手数ですが、下のボタンで再発行してください（再発行すると、以前のコードと指導者ログインは使えなくなります）。</p>`)
      : `<p style="font-size:14px;">現在の状態：<b>未設定</b>（下のボタンで発行できます）</p>`}
    <form method="POST" action="/admin/teams/${team.id}/coach-code" onsubmit="return confirm('指導者コードを${team.coach_code_hash ? "再発行" : "発行"}します。新しい5桁の数字が自動で発行され、${team.coach_code_hash ? "以前の指導者コードと指導者ログインは使えなくなります。" : ""}よろしいですか？');" style="margin-top:12px;">
      <button class="btn" type="submit">指導者コードを${team.coach_code_hash ? "再発行する" : "発行する"}（5桁の数字を自動発行）</button>
    </form>
    <p class="note">指導者コードは、システムが自動発行する5桁の数字です。発行したコードは、次の画面で一度だけ表示されるほか、この管理画面でも確認できます（管理者以外には表示されません）。指導者は「チームコード＋指導者コード」の両方を入力したときだけ、指導者画面と全選手の個人ページ（閲覧専用）を開けます。選手には教えないでください。再発行すると、以前のコードでは入れなくなり、入っていた指導者のログインも解除されます。</p>
  </div>
  <div class="card">
    <div style="font-weight:800;margin-bottom:8px;">登録済みの個人（${members.length}名）</div>
    ${members.length ? `<table class="left"><tr><th>名前</th><th>記録</th><th>電話番号</th><th>状態</th><th>操作</th></tr>${memberRows}</table>` : `<p style="font-size:14px;">まだ登録した選手はいません。</p>`}
    <p class="note">選手の登録は、選手本人がチームページ（/t/${esc(team.slug)}）でチームコードを入力し、「個人登録」から自分で行います（名前と電話番号）。運営・指導者が名簿を事前登録する方式ではありません。ログインは「チームコード＋本人の電話番号（InBodyのID）」です。</p>
    <p class="note">電話番号を変えた・忘れた選手がいたら、本人確認のうえ、ここで新しい電話番号を「再登録」するか、「電話番号リセット」を押してください（リセット後は、本人がチームページで新しい電話番号を登録し直せます）。どちらの場合も本人のログインはすべて解除されます。電話番号は暗号化して保存され、ここには下4桁だけが表示されます。</p>
    <p class="note">パスワードに「自分の好きな数字」を設定した選手がその数字を忘れた場合は、上の「パスワード」欄で数字を確認して、本人に伝えてください（指導者画面の選手一覧でも確認できます）。この確認用の表示は、運営と指導者（自チームのみ）にだけ見えます。選手を変更したい場合は、選手本人が個人ページの「パスワードの設定」から変更できます。</p>
    <p class="note">「無効化」した選手はチームページの一覧に表示されず、ログインもできなくなります（記録データは残ります）。</p>
  </div>
  ${gradeAvgHtml}
  <h2>測定・目標の記録（新しい順・最大200件）</h2>
  <div class="card">
    ${recs.length ? `<table><tr><th>日付</th><th>名前</th><th>身長</th><th>体重</th><th>筋肉量</th><th>体脂肪率</th><th>除脂肪量</th><th>骨格筋率</th><th>FFMI</th><th>振り返り</th></tr>${recRows}</table><p class="note"><a href="/admin/teams/${team.id}/export.csv">CSVでダウンロード</a>（全記録）</p>` : `<p style="font-size:14px;">まだ記録がありません。</p>`}
  </div>
  <h2>指導者からのコメント（新しい順・最大200件）</h2>
  <div class="card">
    ${ccs.length ? `<table class="left"><tr><th>選手</th><th>日付</th><th>コメント</th></tr>${ccRows}</table>` : `<p style="font-size:14px;">まだコメントはありません。</p>`}
    <p class="note">指導者が、各選手の個人ページ（指導者ビュー）から書いた一言コメントです。運営はここで内容を確認できます（運営からは書けません）。各選手の個人ページでも確認できます。</p>
  </div>
  <h2>チームの削除</h2>
  <div class="card" style="border:2px solid #b3261e;">
    <p style="font-size:14px;">このチームを削除すると、所属する選手・測定記録・追加の測定項目とその記録値・トレーニング記録・コンディショニング記録・のびしろメモ・指導者からのコメントのすべてが完全に削除され、<b>元に戻すことはできません</b>。テスト用に作ったチームの後片付けなど、本当に不要な場合だけ実行してください。</p>
    <p style="margin-top:10px;"><a class="btn" href="/admin/teams/${team.id}/delete" style="background:#b3261e;">チームを削除する…</a></p>
  </div>`;
  return layout({ title: `${team.name} の管理`, headerSub: "運営専用", body, wide: true });
}

/* チーム削除の確認画面：取り消せない操作のため、削除される内容を明示し、
   チーム名をそのまま入力しないと実行できない形にする */
async function adminTeamDeletePage(env, team, error = "") {
  const mc = await env.DB.prepare("SELECT COUNT(*) AS c FROM members WHERE team_id = ?").bind(team.id).first();
  const rc = await env.DB.prepare("SELECT COUNT(*) AS c FROM records WHERE team_id = ?").bind(team.id).first();
  const tc = await env.DB.prepare("SELECT COUNT(*) AS c FROM training_logs WHERE team_id = ?").bind(team.id).first();
  const kc2 = await env.DB.prepare("SELECT COUNT(*) AS c FROM conditioning_logs WHERE team_id = ?").bind(team.id).first();
  const ic = await env.DB.prepare("SELECT COUNT(*) AS c FROM training_items WHERE team_id = ?").bind(team.id).first();
  const mic = await env.DB.prepare("SELECT COUNT(*) AS c FROM measure_items WHERE team_id = ?").bind(team.id).first();
  const rvc = await env.DB.prepare("SELECT COUNT(*) AS c FROM record_values WHERE team_id = ?").bind(team.id).first();
  const nc = await env.DB.prepare("SELECT COUNT(*) AS c FROM memos WHERE team_id = ?").bind(team.id).first();
  const kc = await env.DB.prepare("SELECT COUNT(*) AS c FROM coach_comments WHERE team_id = ?").bind(team.id).first();
  const mlc = await env.DB.prepare("SELECT COUNT(*) AS c FROM meal_logs WHERE team_id = ?").bind(team.id).first();
  const mpc = await env.DB.prepare("SELECT COUNT(*) AS c FROM meal_photos WHERE team_id = ?").bind(team.id).first();
  const body = `
  <p><a href="/admin/teams/${team.id}">← ${esc(team.name)} の管理画面に戻る</a></p>
  <h2>チームの削除（最終確認）</h2>
  <div class="card" style="border:2px solid #b3261e;">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:14.5px;">チーム <b>${esc(team.name)}</b>（/t/${esc(team.slug)}）を削除します。</p>
    <p style="font-size:14px;margin-top:10px;">削除すると、次のデータが<b>すべて完全に削除</b>され、元に戻すことはできません。</p>
    <ul style="font-size:14px;line-height:1.9;margin:8px 0 0 20px;">
      <li>チームそのもの（チームページ・チームコードでの入室もできなくなります）</li>
      <li>所属する選手 ${mc.c} 名の登録</li>
      <li>測定・目標の記録 ${rc.c} 件</li>
      <li>追加の測定項目 ${mic.c} 件（その記録値 ${rvc.c} 件）</li>
      <li>トレーニング記録 ${tc.c} 件</li>
      <li>コンディショニング記録 ${kc2.c} 件</li>
      <li>選手が追加した種目 ${ic.c} 件</li>
      <li>のびしろメモ（独立メモ） ${nc.c} 件</li>
      <li>指導者からのコメント ${kc.c} 件</li>
      <li>食事記録 ${mlc.c} 件（写真 ${mpc.c} 枚）</li>
      <li>選手・指導者のログイン状態（すべて解除されます）</li>
    </ul>
    <p style="font-size:14px;margin-top:12px;">本当に削除する場合は、確認のため、下の欄にチーム名 <b>${esc(team.name)}</b> をそのまま入力してください。</p>
    <form method="POST" action="/admin/teams/${team.id}/delete">
      <label>チーム名（確認入力）</label>
      <input name="confirm_name" type="text" required placeholder="${esc(team.name)}">
      <button class="btn" type="submit" style="background:#b3261e;">チームを完全に削除する</button>
    </form>
    <p style="margin-top:12px;"><a href="/admin/teams/${team.id}">やめておく（管理画面に戻る）</a></p>
  </div>`;
  return layout({ title: `${team.name} の削除`, headerSub: "運営専用", body, wide: true });
}

async function adminExportCsv(env, team) {
  const res = await env.DB.prepare(
    `SELECT r.id, r.round, m.name, m.grade AS member_grade, r.weight, r.muscle, r.fat_pct, r.smr_pct, r.ffmi, r.height, r.prev_rating, r.prev_effort,
            r.body_goal_type, r.body_goal_value, r.action_goals, r.action_free, r.aspiration, r.created_at
     FROM records r JOIN members m ON m.id = r.member_id
     WHERE r.team_id = ? ORDER BY m.sort ASC, r.round ASC`
  ).bind(team.id).all();
  const rows = res.results || [];
  /* チーム共通の追加項目は、指導者向け全記録CSVと同じく末尾に列を足す（2026-11-27） */
  const measureItems = await teamMeasureItems(env, team.id);
  const valuesMap = await teamRecordValuesMap(env, team.id);
  const csvEsc = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const head = ["回", "名前", "学年", "身長cm", "体重kg", "筋肉量kg", "体脂肪率%", "除脂肪量kg", "骨格筋率%", "FFMI", "前回達成度", "工夫したこと", "目標", "達成したらどうなりたいか", "記録日時",
    ...measureItems.map((it) => it.unit ? `${it.name}（${it.unit}）` : it.name)];
  const lines = [head.map(csvEsc).join(",")];
  for (const r of rows) {
    /* 除脂肪量は体重・体脂肪率からの自動計算（小数第1位まで）。計算できない場合は空欄 */
    const ffm = ffmOf(r);
    const vm = valuesMap.get(Number(r.id));
    /* 学年（2026-12-03 追加）：未設定の選手は空欄にする */
    const gv = gradeOf({ grade: r.member_grade });
    lines.push([
      r.round, r.name, gv !== null ? gv : "", r.height, r.weight, r.muscle, r.fat_pct, ffm === null ? "" : Math.round(ffm * 10) / 10, r.smr_pct, r.ffmi, r.prev_rating ?? "", r.prev_effort,
      goalCombinedText(r), r.aspiration, r.created_at,
      ...measureItems.map((it) => (vm && vm.has(Number(it.id)) ? vm.get(Number(it.id)) : "")),
    ].map(csvEsc).join(","));
  }
  return new Response("﻿" + lines.join("\r\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="records-${team.slug}.csv"`,
    },
  });
}

/* 全データバックアップ（管理者専用）：全チーム・全選手・全測定記録・全トレーニング記録・
   全コンディショニング記録・全のびしろメモ（独立メモ）・全指導者コメント・全目標（独立記録）・
   全追加測定項目とその記録値を1つの JSON ファイルでダウンロードする。セッションと
   ワンタイムトークン（pending_logins）は含めない（ログイン状態は復元の対象外）。
   電話番号は平文を保存していないため、照合用のソルト＋ハッシュ＋下4桁までを含める
   （復元時にそのまま戻せば、選手は登録済みの電話番号のままログインを継続できる）。
   チームコード・指導者コードも照合用ハッシュを含め、指導者コードは管理画面表示用の平文も含める。 */
async function adminBackupJson(env) {
  const all = async (sql) => (await env.DB.prepare(sql).all()).results || [];
  const data = {
    app: "nobishiro-note",
    format_version: 1,
    exported_at: nowIso(),
    teams: await all("SELECT * FROM teams ORDER BY id ASC"),
    members: await all("SELECT * FROM members ORDER BY id ASC"),
    records: await all("SELECT * FROM records ORDER BY id ASC"),
    training_logs: await all("SELECT * FROM training_logs ORDER BY id ASC"),
    conditioning_logs: await all("SELECT * FROM conditioning_logs ORDER BY id ASC"),
    training_items: await all("SELECT * FROM training_items ORDER BY id ASC"),
    measure_items: await all("SELECT * FROM measure_items ORDER BY id ASC"),
    record_values: await all("SELECT * FROM record_values ORDER BY id ASC"),
    memos: await all("SELECT * FROM memos ORDER BY id ASC"),
    coach_comments: await all("SELECT * FROM coach_comments ORDER BY id ASC"),
    goals: await all("SELECT * FROM goals ORDER BY id ASC"),
    push_subscriptions: await all("SELECT * FROM push_subscriptions ORDER BY id ASC"),
    meal_logs: await all("SELECT * FROM meal_logs ORDER BY id ASC"),
    meal_calories: await all("SELECT * FROM meal_calories ORDER BY id ASC"),
    /* 食事写真はバイナリ本体（data）を含めず、メタ情報だけを含める（2026-12-01）。
       JSON が写真の分量で膨らむのを避けるための叩き台の判断で、写真本体の保全は
       本番運用で R2 化する際にあわせて見直す */
    meal_photos: await all("SELECT id, meal_log_id, team_id, member_id, mime, size, created_at FROM meal_photos ORDER BY id ASC"),
    profile_photos: await all("SELECT id, team_id, member_id, mime, size, created_at FROM profile_photos ORDER BY id ASC"),
  };
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${jst.getUTCFullYear()}${p(jst.getUTCMonth() + 1)}${p(jst.getUTCDate())}-${p(jst.getUTCHours())}${p(jst.getUTCMinutes())}${p(jst.getUTCSeconds())}`;
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="nobishiro-backup-${stamp}.json"`,
    },
  });
}

async function handleAdmin(env, request, url, path) {
  const method = request.method;

  if (path === "/admin/setup") {
    if (await hasAdminAccount(env)) return redirect("/admin/login");
    if (method === "GET") return html(adminSetupPage());
    if (method === "POST") {
      const f = await readForm(request);
      const name = String(f.name || "").trim();
      const password = String(f.password || "");
      if (!name || password.length < 8) return html(adminSetupPage("入力内容をご確認ください（パスワードは8文字以上）。"), 400);
      const salt = randomHex(16);
      const hash = await hashPassword(password, salt);
      await env.DB.prepare("INSERT INTO admins (name, pw_salt, pw_hash, created_at) VALUES (?, ?, ?, ?)")
        .bind(name, salt, hash, nowIso()).run();
      const token = await createSession(env, "admin", null);
      return redirect("/admin", { "Set-Cookie": setCookie(ADMIN_COOKIE, token, true) });
    }
  }

  if (path === "/admin/login") {
    if (method === "GET") {
      if (!(await hasAdminAccount(env)) && !env.ADMIN_PASSWORD) return redirect("/admin/setup");
      if (await isAdmin(env, request)) return redirect("/admin");
      return html(adminLoginPage());
    }
    if (method === "POST") {
      const f = await readForm(request);
      const password = String(f.password || "");
      let ok = false;
      const adminsRes = await env.DB.prepare("SELECT * FROM admins").all();
      for (const a of adminsRes.results || []) {
        if (await verifyPassword(password, a.pw_salt, a.pw_hash)) { ok = true; break; }
      }
      if (!ok && env.ADMIN_PASSWORD && password === env.ADMIN_PASSWORD) ok = true;
      if (!ok) return html(adminLoginPage("パスワードが違います。"), 401);
      const token = await createSession(env, "admin", null);
      return redirect("/admin", { "Set-Cookie": setCookie(ADMIN_COOKIE, token, true) });
    }
  }

  if (path === "/admin/logout" && method === "POST") {
    const token = parseCookies(request)[ADMIN_COOKIE];
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
    return redirect("/", { "Set-Cookie": clearCookieHeader(ADMIN_COOKIE) });
  }

  // 以下は管理者ログイン必須
  if (!(await isAdmin(env, request))) return redirect("/admin/login");

  if (path === "/admin" && method === "GET") return html(await adminHomePage(env));

  if (path === "/admin/backup.json" && method === "GET") return adminBackupJson(env);

  if (path === "/admin/teams" && method === "POST") {
    const f = await readForm(request);
    const name = String(f.name || "").trim();
    const slug = String(f.slug || "").trim().toLowerCase();
    const code = String(f.code || "");
    /* チーム種別：'support'（既定・従来形）か 'standalone'（単体）以外は受け付けない */
    const teamType = String(f.team_type || "support") === "standalone" ? "standalone" : "support";
    /* 指導者コードはチーム作成と同時にシステムが自動発行する（5桁のランダムな数字。
       運営が考える方式はやめた）。チームコードと一致する値は生成しない
       （同じだと、選手が知っているコードで指導者ビューが開いてしまうため） */
    if (!name || !/^[a-z0-9-]{2,40}$/.test(slug) || code.length < 4) {
      return html(await adminHomePage(env, "入力内容をご確認ください（チーム名・スラッグ・チームコード4文字以上が必要です）。"), 400);
    }
    const exists = await getTeamBySlug(env, slug);
    if (exists) return html(await adminHomePage(env, "そのスラッグは既に使われています。"), 400);
    const coachCode = await generateCoachCode(code);
    const codeHash = await sha256Hex(code);
    const coachCodeHash = await sha256Hex(coachCode);
    /* 照合用ハッシュと、管理画面で運営だけが確認するための平文を併せて保存する */
    const ins = await env.DB.prepare("INSERT INTO teams (name, slug, code_hash, coach_code_hash, coach_code_plain, team_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(name, slug, codeHash, coachCodeHash, coachCode, teamType, nowIso()).run();
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(ins.meta.last_row_id).first();
    return html(adminTeamCreatedPage(team, code, coachCode, url.origin));
  }

  /* 指導者コードの発行・再発行（システムが5桁のランダムな数字を自動発行する。
     未設定チームへの初回発行もこの操作で行う。再発行時は既存の指導者セッションを全て解除し、
     新しいコードの平文はこの応答の確認画面で一度だけ表示する。管理画面の表示用平文も切り替える） */
  const cc = path.match(/^\/admin\/teams\/(\d+)\/coach-code$/);
  if (cc && method === "POST") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(cc[1])).first();
    if (!team) return html("Not found", 404);
    const coachCode = await generateCoachCode("", team.code_hash);
    const coachCodeHash = await sha256Hex(coachCode);
    await env.DB.prepare("UPDATE teams SET coach_code_hash = ?, coach_code_plain = ? WHERE id = ?").bind(coachCodeHash, coachCode, team.id).run();
    await env.DB.prepare("DELETE FROM sessions WHERE kind = 'coach' AND team_id = ?").bind(team.id).run();
    const updated = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(team.id).first();
    return html(adminCoachCodeIssuedPage(updated, coachCode));
  }

  /* チーム種別の変更（サポート⇔単体）。単体では個人ページにクーポンを出さない */
  const tt = path.match(/^\/admin\/teams\/(\d+)\/type$/);
  if (tt && method === "POST") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(tt[1])).first();
    if (!team) return html("Not found", 404);
    const f = await readForm(request);
    const teamType = String(f.team_type || "");
    if (teamType !== "support" && teamType !== "standalone") {
      return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("チーム種別の指定が正しくありません")}`);
    }
    await env.DB.prepare("UPDATE teams SET team_type = ? WHERE id = ?").bind(teamType, team.id).run();
    return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("チーム種別を「" + (teamType === "standalone" ? "単体" : "サポート") + "」に変更しました")}`);
  }

  /* 支払い区分の変更（月払い⇔年払い）。起算日はチーム作成日で固定のため、
     ここでは区分だけを記録する。実際の請求・入金はシステム外（手作業） */
  const bc = path.match(/^\/admin\/teams\/(\d+)\/billing$/);
  if (bc && method === "POST") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(bc[1])).first();
    if (!team) return html("Not found", 404);
    const f = await readForm(request);
    const cycle = String(f.billing_cycle || "");
    if (cycle !== "monthly" && cycle !== "yearly") {
      return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("支払い区分の指定が正しくありません")}`);
    }
    await env.DB.prepare("UPDATE teams SET billing_cycle = ? WHERE id = ?").bind(cycle, team.id).run();
    return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("支払い区分を「" + (cycle === "yearly" ? "年払い" : "月払い") + "」に変更しました")}`);
  }

  /* 競技・活動レベル（PAL）の変更。個人ページの「目安の摂取カロリー」（2方式の平均）の計算に使う。
     競技は SPORT_PALS のキーのいずれか、PAL は 1.0〜3.0 の数値だけを受け付ける */
  const sp = path.match(/^\/admin\/teams\/(\d+)\/sport$/);
  if (sp && method === "POST") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(sp[1])).first();
    if (!team) return html("Not found", 404);
    const f = await readForm(request);
    const sport = SPORT_PALS.find((s) => s.key === String(f.sport || ""));
    const pal = num(f.pal);
    if (!sport || pal === null || pal < 1.0 || pal > 3.0) {
      return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("競技・活動レベルの指定が正しくありません")}`);
    }
    await env.DB.prepare("UPDATE teams SET sport = ?, pal = ? WHERE id = ?").bind(sport.key, pal, team.id).run();
    return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("競技を「" + sport.label + "」、活動レベルを " + pal + " に設定しました")}`);
  }

  /* エネルギー算出基準の変更（2026-12-03 本人指示）。個人ページの「目安の摂取カロリー」の
     計算方法をチーム単位で切り替える。'current'＝現行方式（既定）／'ideal'＝理想体重×70kcal。
     切り替えはこの明示操作のときだけ行い、既存チームの既定は 'current' のまま */
  const eb = path.match(/^\/admin\/teams\/(\d+)\/energy$/);
  if (eb && method === "POST") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(eb[1])).first();
    if (!team) return html("Not found", 404);
    const f = await readForm(request);
    const basis = String(f.energy_basis || "");
    if (basis !== "current" && basis !== "ideal") {
      return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("エネルギー算出基準の指定が正しくありません")}`);
    }
    await env.DB.prepare("UPDATE teams SET energy_basis = ? WHERE id = ?").bind(basis, team.id).run();
    return redirect(`/admin/teams/${team.id}?msg=${encodeURIComponent("エネルギー算出基準を「" + (basis === "ideal" ? "理想体重 × 70kcal" : "現行方式（JISS式と基礎代謝基準値方式の平均）") + "」に変更しました")}`);
  }

  /* チームの削除（確認画面 → チーム名の入力が一致した場合だけ実行）。
     紐づくデータをすべて削除する。他チームのデータには触れない */
  const td = path.match(/^\/admin\/teams\/(\d+)\/delete$/);
  if (td && (method === "GET" || method === "POST")) {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(td[1])).first();
    if (!team) return html("Not found", 404);
    if (method === "GET") return html(await adminTeamDeletePage(env, team));
    const f = await readForm(request);
    const confirmName = String(f.confirm_name || "").trim();
    if (confirmName !== team.name) {
      return html(await adminTeamDeletePage(env, team, "入力したチーム名が一致しません。削除は実行されていません。"), 400);
    }
    await env.DB.prepare("DELETE FROM records WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM record_values WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM measure_items WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM training_logs WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM conditioning_logs WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM training_items WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM memos WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM coach_comments WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM goals WHERE team_id = ?").bind(team.id).run();
    await deleteMealPhotoObjectsForTeam(env, team.id);
    await env.DB.prepare("DELETE FROM meal_photos WHERE team_id = ?").bind(team.id).run();
    await deleteProfilePhotoObjectsForTeam(env, team.id);
    await env.DB.prepare("DELETE FROM profile_photos WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM meal_logs WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM meal_calories WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM pending_logins WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM sessions WHERE team_id = ? OR member_id IN (SELECT id FROM members WHERE team_id = ?)").bind(team.id, team.id).run();
    await env.DB.prepare("DELETE FROM members WHERE team_id = ?").bind(team.id).run();
    await env.DB.prepare("DELETE FROM teams WHERE id = ?").bind(team.id).run();
    return html(await adminHomePage(env, "", `チーム「${team.name}」を削除しました`));
  }

  const tm = path.match(/^\/admin\/teams\/(\d+)$/);
  if (tm && method === "GET") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(tm[1])).first();
    if (!team) return html("Not found", 404);
    return html(await adminTeamPage(env, team, url.searchParams.get("msg") || ""));
  }

  /* 学年ごとの平均の専用ページ（管理画面・管理者ログイン必須エリア内） */
  const ga = path.match(/^\/admin\/teams\/(\d+)\/grade-averages$/);
  if (ga && method === "GET") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(ga[1])).first();
    if (!team) return html("Not found", 404);
    return html(await adminGradeAveragesPage(env, team));
  }

  const pr = path.match(/^\/admin\/members\/(\d+)\/phone-reset$/);
  if (pr && method === "POST") {
    const member = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(Number(pr[1])).first();
    if (!member) return html("Not found", 404);
    await env.DB.prepare("UPDATE members SET phone_salt = '', phone_hash = '', phone_last4 = '' WHERE id = ?").bind(member.id).run();
    await env.DB.prepare("DELETE FROM sessions WHERE kind = 'member' AND member_id = ?").bind(member.id).run();
    return redirect(`/admin/teams/${member.team_id}?msg=${encodeURIComponent(member.name + " さんの電話番号をリセットしました。本人が新しい電話番号を登録し直せます")}`);
  }

  const pu = path.match(/^\/admin\/members\/(\d+)\/phone$/);
  if (pu && method === "POST") {
    const member = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(Number(pu[1])).first();
    if (!member) return html("Not found", 404);
    const f = await readForm(request);
    const phone = normalizePhone(f.phone || "");
    if (!isValidPhone(phone)) {
      return redirect(`/admin/teams/${member.team_id}?msg=${encodeURIComponent("電話番号の形式が正しくありません（10〜11桁の数字で入力してください）")}`);
    }
    const salt = randomHex(16);
    const hash = await hashPhone(phone, salt);
    await env.DB.prepare("UPDATE members SET phone_salt = ?, phone_hash = ?, phone_last4 = ? WHERE id = ?")
      .bind(salt, hash, phone.slice(-4), member.id).run();
    await env.DB.prepare("DELETE FROM sessions WHERE kind = 'member' AND member_id = ?").bind(member.id).run();
    return redirect(`/admin/teams/${member.team_id}?msg=${encodeURIComponent(member.name + " さんの電話番号を再登録しました（下4桁 " + phone.slice(-4) + "）")}`);
  }

  const ta = path.match(/^\/admin\/members\/(\d+)\/toggle-active$/);
  if (ta && method === "POST") {
    const member = await env.DB.prepare("SELECT * FROM members WHERE id = ?").bind(Number(ta[1])).first();
    if (!member) return html("Not found", 404);
    const next = Number(member.active ?? 1) === 0 ? 1 : 0;
    await env.DB.prepare("UPDATE members SET active = ? WHERE id = ?").bind(next, member.id).run();
    if (next === 0) {
      await env.DB.prepare("DELETE FROM sessions WHERE kind = 'member' AND member_id = ?").bind(member.id).run();
    }
    return redirect(`/admin/teams/${member.team_id}?msg=${encodeURIComponent(member.name + " さんを" + (next === 0 ? "無効化" : "有効化") + "しました")}`);
  }

  const ex = path.match(/^\/admin\/teams\/(\d+)\/export\.csv$/);
  if (ex && method === "GET") {
    const team = await env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(Number(ex[1])).first();
    if (!team) return html("Not found", 404);
    return adminExportCsv(env, team);
  }

  return html("Not found", 404);
}

/* ================= チーム側 ================= */

function teamCodePage(team, error = "") {
  const body = `
  <h2>チームコードの入力</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">${esc(team.name)} のページです。チームコード（合言葉）を入力してください。</p>
    <form method="POST" action="/t/${esc(team.slug)}/enter">
      <label>チームコード</label>
      <input name="code" type="text" required autocomplete="username">
      <button class="btn" type="submit">入室する</button>
    </form>
    <p class="note">このノートは、チームコードをお持ちの方専用です。</p>
    ${infoDetails("入室後の使い方", `<p style="font-size:13.5px;margin-top:8px;">チームコードは、チームの選手・指導者にお渡ししています。コードをお持ちでない方は登録・利用できません。</p>
        <p style="font-size:13.5px;margin-top:4px;">入室したあとは、登録済みのパスワードでログインすると、自分の個人ページが見られます。初めての方も、入室後に「個人登録」からご自身で登録できます。</p>`)}
  </div>
  <h2>指導者の方へ</h2>
  <div class="card">
    <p style="font-size:14px;">指導者の方は、「チームコード」と「指導者コード」の両方を入力して入ってください。見られるのはこのチームの情報だけです。</p>
    <a class="btn orange" href="/t/${esc(team.slug)}/coach-login">指導者として入る</a>
  </div>`;
  return layout({ title: team.name, headerSub: `${team.name}｜のびしろノート`, body, badge: teamBadge(team) });
}

function registerPage(team, error = "") {
  const body = `
  <h2>個人登録（初めての方）</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">${esc(team.name)} の選手として、ご自身で登録します。登録した本人だけが、自分の個人ページを見られます。</p>
    <form method="POST" action="/t/${esc(team.slug)}/register">
      <label>名前</label>
      <input name="name" type="text" required autocomplete="name" placeholder="例：山田 太郎">
      <label>電話番号（InBodyのIDに使っている番号）</label>
      <input name="phone" type="tel" inputmode="tel" required autocomplete="tel" placeholder="例：09012345678（ハイフンなしでも可）">
      <label>電話番号（確認のためもう一度）</label>
      <input name="phone_confirm" type="tel" inputmode="tel" required autocomplete="tel" placeholder="同じ番号をもう一度">
      <label>生年月日</label>
      <input name="birthdate" type="date" required autocomplete="bday">
      <label>性別</label>
      <label class="radio-line"><input type="radio" name="sex" value="male" required> 男</label>
      <label class="radio-line"><input type="radio" name="sex" value="female" required> 女</label>
      <label>学年（任意）</label>
      <select name="grade">
        ${gradeOptionsHtml(null)}
      </select>
      <label>競技（任意）</label>
      <select name="sport">
        ${SPORT_PALS.map((s) => `<option value="${s.key}" ${sportEntry(team).key === s.key ? "selected" : ""}>${esc(s.label)}</option>`).join("")}
      </select>
      ${infoDetails("登録内容の使い方", `<p style="font-size:13.5px;margin-top:8px;">生年月日と性別、競技は、個人ページに表示される「目安の摂取カロリー」の計算に使います（最初はチームの競技が選ばれています）。学年は、指導者画面の選手一覧や、管理画面の「学年ごとの平均」の集計に使います。</p>
        <p style="font-size:13.5px;margin-top:4px;">見られるのは、あなたと、あなたのチームの指導者と運営だけです。</p>`)}
      <label>ログイン用パスワードの決め方</label>
      <label class="radio-line"><input type="radio" name="pw_mode" value="phone" checked> 電話番号をパスワードにする</label>
      <label class="radio-line"><input type="radio" name="pw_mode" value="custom"> 自分の好きな数字をパスワードにする</label>
      ${isStandaloneTeam(team) ? "" : `<p class="note">サポートチームは、電話番号をパスワードにするのが基本です。電話番号で困らない方は、そのまま上の「電話番号をパスワードにする」で登録してください。</p>`}
      <div id="custom-pw-fields">
        <label>好きな数字（4桁以上の数字のみ・12桁まで）</label>
        <input name="custom_pw" type="password" inputmode="numeric" autocomplete="new-password" placeholder="例：246810（4〜12桁の数字）">
        <label>好きな数字（確認のためもう一度）</label>
        <input name="custom_pw_confirm" type="password" inputmode="numeric" autocomplete="new-password" placeholder="同じ数字をもう一度">
        <p class="note">この数字は、次回からのログインで「電話番号」とあわせて入力します。忘れてしまった場合は、指導者か運営に聞いてください（指導者の画面で確認できます）。</p>
      </div>
      <button class="btn" type="submit">登録して個人ページを開く</button>
    </form>
    <script>
      (function () {
        var fields = document.getElementById("custom-pw-fields");
        var radios = document.querySelectorAll('input[name="pw_mode"]');
        function sync() {
          var custom = document.querySelector('input[name="pw_mode"]:checked');
          fields.style.display = custom && custom.value === "custom" ? "" : "none";
        }
        radios.forEach(function (r) { r.addEventListener("change", sync); });
        sync();
      })();
    </script>
    <p class="note">「電話番号をパスワードにする」を選ぶと、その電話番号が次回からのパスワードになります（IDはチームコードです）。</p>
    ${infoDetails("登録の注意", `<p style="font-size:13.5px;margin-top:8px;">電話番号は、InBodyのIDと同じ番号を登録してください。このノートはチーム専用で、チームコードをお持ちの方のみ登録できます。</p>
        <p style="font-size:13.5px;margin-top:4px;">電話番号は暗号化して保存され、画面には下4桁だけが表示されます。番号を変えた・忘れた場合は、運営または指導者に本人確認のうえ対応してもらってください。</p>`)}
  </div>
  <p><a href="/t/${esc(team.slug)}">← 戻る</a></p>`;
  return layout({ title: "個人登録", headerSub: `${team.name}｜のびしろノート`, body, badge: teamBadge(team) });
}

/* 電話番号が未登録（リセット済み）の選手が、新しい電話番号を登録し直す画面 */
function setPhonePage(team, member, error = "") {
  const body = `
  <h2>電話番号の登録（${esc(member.name)} さん）</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">この選手の電話番号は、まだ登録されていません（リセットされた状態です）。新しい電話番号を登録してください。登録した番号が、次回からのログインに使うパスワードになります。</p>
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/set-phone">
      <label>電話番号（InBodyのIDに使っている番号）</label>
      <input name="phone" type="tel" inputmode="tel" required autocomplete="tel" placeholder="例：09012345678（ハイフンなしでも可）">
      <label>電話番号（確認のためもう一度）</label>
      <input name="phone_confirm" type="tel" inputmode="tel" required autocomplete="tel" placeholder="同じ番号をもう一度">
      <button class="btn" type="submit">電話番号を登録して個人ページを開く</button>
    </form>
    <p class="note">心当たりのないリセットの場合は、運営にお知らせください。</p>
  </div>
  <p><a href="/t/${esc(team.slug)}">← チームページに戻る</a></p>`;
  return layout({ title: "電話番号の登録", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 本人が自分のパスワードを変更する画面（個人ページの設定）。
   現在の「好きな数字」そのものは本人向け画面には表示しない（見えるのは指導者・運営だけ） */
function passwordSettingsPage(team, member, error = "") {
  const custom = hasCustomPin(member);
  const body = `
  <h2>パスワードの設定（${esc(member.name)} さん）</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">いまのパスワードは、<b>${custom ? "自分の好きな数字" : "電話番号"}</b> です。下から選び直せます。</p>
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/password">
      <label>ログイン用パスワードの決め方</label>
      <label class="radio-line"><input type="radio" name="pw_mode" value="phone" ${custom ? "" : "checked"}> 電話番号をパスワードにする</label>
      <label class="radio-line"><input type="radio" name="pw_mode" value="custom" ${custom ? "checked" : ""}> 自分の好きな数字をパスワードにする</label>
      <div id="custom-pw-fields">
        <label>好きな数字（4桁以上の数字のみ・12桁まで）</label>
        <input name="custom_pw" type="password" inputmode="numeric" autocomplete="new-password" placeholder="例：246810（4〜12桁の数字）">
        <label>好きな数字（確認のためもう一度）</label>
        <input name="custom_pw_confirm" type="password" inputmode="numeric" autocomplete="new-password" placeholder="同じ数字をもう一度">
        <p class="note">数字を変更する場合は、新しい数字を入力してください（いまの数字は、この画面には表示されません）。</p>
      </div>
      <button class="btn" type="submit">パスワードを変更する</button>
    </form>
    <script>
      (function () {
        var fields = document.getElementById("custom-pw-fields");
        var radios = document.querySelectorAll('input[name="pw_mode"]');
        function sync() {
          var sel = document.querySelector('input[name="pw_mode"]:checked');
          fields.style.display = sel && sel.value === "custom" ? "" : "none";
        }
        radios.forEach(function (r) { r.addEventListener("change", sync); });
        sync();
      })();
    </script>
    <p class="note">パスワードを忘れてログインできなくなった場合は、指導者か運営に聞いてください（指導者の画面で確認できます）。</p>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: "パスワードの設定", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 本人が自分のプロフィール（生年月日・性別・競技）を登録・変更する画面（個人ページの設定）。
   既存の選手が後から登録できるようにするためのもの。未登録でも従来機能はそのまま使える。
   登録すると「目安の摂取カロリー」が基礎代謝方式との平均で計算できるようになり、
   競技を選ぶと、その競技の標準PALで計算されるようになる */
function profileSettingsPage(team, member, error = "", photoId = null) {
  const age = hasProfile(member) ? ageOnJstDate(member.birthdate, new Date()) : null;
  const pickedSportKey = memberSportEntry(member) ? memberSportEntry(member).key : sportEntry(team).key;
  const body = `
  <h2>プロフィールの設定（${esc(member.name)} さん）</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">生年月日と性別、競技、理想体重は、個人ページに表示される「目安の摂取カロリー」の計算に使います。</p>
    ${hasProfile(member) ? `<p style="font-size:13.5px;margin-top:6px;">現在の登録：<b>${esc(sexLabel(member))}</b>／生年月日：<b>${esc(fmtBirthdate(member.birthdate))}</b>（${age}歳）${gradeOf(member) !== null ? `／学年：<b>${gradeOf(member)}年</b>` : ""}${memberSportEntry(member) ? `／競技：<b>${esc(memberSportLabel(member))}</b>` : ""}${idealWeightOf(member) !== null ? `／理想体重：<b>${fmt1(idealWeightOf(member))}kg</b>` : ""}</p>` : `<p style="font-size:13.5px;margin-top:6px;">まだ登録されていません。登録すると、目安の摂取カロリーがより正確に計算できます。</p>`}
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/profile" enctype="multipart/form-data">
      <label>生年月日</label>
      <input name="birthdate" type="date" required autocomplete="bday" value="${esc(member.birthdate || "")}">
      <label>性別</label>
      <label class="radio-line"><input type="radio" name="sex" value="male" ${member.sex === "male" ? "checked" : ""} required> 男</label>
      <label class="radio-line"><input type="radio" name="sex" value="female" ${member.sex === "female" ? "checked" : ""} required> 女</label>
      <label>学年（任意）</label>
      <select name="grade">
        ${gradeOptionsHtml(member.grade)}
      </select>
      <p class="note">学年は、指導者画面の選手一覧や、管理画面の「学年ごとの平均」の集計に使います。</p>
      <label>競技（任意）</label>
      <select name="sport">
        ${SPORT_PALS.map((s) => `<option value="${s.key}" ${pickedSportKey === s.key ? "selected" : ""}>${esc(s.label)}</option>`).join("")}
      </select>
      <p class="note">競技を選ぶと、「目安の摂取カロリー」はその競技の活動レベル（標準値）で計算されます。最初はチームの競技が選ばれています。</p>
      <label>理想体重（目標体重・任意）</label>
      <input name="ideal_weight" type="number" step="0.1" min="20" max="200" inputmode="decimal" value="${idealWeightOf(member) !== null ? idealWeightOf(member) : ""}" placeholder="例：60.0">
      <p class="note">目標にしたい体重（kg）です。チームの設定によっては、「目安の摂取カロリー」の計算に使います（理想体重 × 70kcal）。空欄にすると未設定に戻ります。</p>
      ${facePhotoFieldHtml(team, member, photoId)}
      <button class="btn" type="submit">プロフィールを保存する</button>
    </form>
    ${photoCompressScriptHtml("face-photo-input")}
    <p class="note">生年月日と性別、学年、競技、理想体重、顔写真を見られるのは、あなたと、あなたのチームの指導者と運営だけです。他の選手には表示されません。</p>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: "プロフィールの設定", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 指導者が自チームの選手情報を編集する画面（2026-12-03 本人指示で追加）。
   指導者画面（指導者セッション）から、選手の名前とプロフィール（生年月日・性別・
   競技・理想体重）を直せるようにするもの。項目と検証は本人のプロフィール設定と
   同等（＋名前）。電話番号・パスワードには触らない。生年月日・性別は、未登録の
   選手では空欄のまま保存できるようにし（名前だけの変更も可）、入力がある場合
   だけ検証する（ルート側で処理する） */
function coachProfilePage(team, member, error = "", photoId = null) {
  const pickedSportKey = memberSportEntry(member) ? memberSportEntry(member).key : sportEntry(team).key;
  const body = `
  <h2>選手情報の編集（${esc(member.name)} さん）</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">指導者として、${esc(member.name)} さんの名前とプロフィールを編集します。保存すると、個人ページ・指導者画面の選手一覧・チーム平均・CSVの表示に反映されます。</p>
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/coach-profile" enctype="multipart/form-data">
      <label>名前</label>
      <input name="name" type="text" required value="${esc(member.name)}" autocomplete="off">
      <label>生年月日</label>
      <input name="birthdate" type="date" autocomplete="bday" value="${esc(member.birthdate || "")}">
      <label>性別</label>
      <label class="radio-line"><input type="radio" name="sex" value="male" ${member.sex === "male" ? "checked" : ""}> 男</label>
      <label class="radio-line"><input type="radio" name="sex" value="female" ${member.sex === "female" ? "checked" : ""}> 女</label>
      <label>学年（任意）</label>
      <select name="grade">
        ${gradeOptionsHtml(member.grade)}
      </select>
      <p class="note">学年は、指導者画面の選手一覧や、管理画面の「学年ごとの平均」の集計に使います。</p>
      <label>競技（任意）</label>
      <select name="sport">
        ${SPORT_PALS.map((s) => `<option value="${s.key}" ${pickedSportKey === s.key ? "selected" : ""}>${esc(s.label)}</option>`).join("")}
      </select>
      <p class="note">競技を選ぶと、「目安の摂取カロリー」はその競技の活動レベル（標準値）で計算されます。</p>
      <label>理想体重（目標体重・任意）</label>
      <input name="ideal_weight" type="number" step="0.1" min="20" max="200" inputmode="decimal" value="${idealWeightOf(member) !== null ? idealWeightOf(member) : ""}" placeholder="例：60.0">
      <p class="note">目標にしたい体重（kg）です。空欄にすると未設定に戻ります。</p>
      ${facePhotoFieldHtml(team, member, photoId)}
      <button class="btn" type="submit">選手情報を保存する</button>
    </form>
    ${photoCompressScriptHtml("face-photo-input")}
    <p class="note">生年月日・性別が未登録の選手は、空欄のままでも保存できます。電話番号とパスワードは、ここでは変更しません。</p>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a>　<a href="/t/${esc(team.slug)}/coach">← 指導者画面に戻る</a></p>`;
  return layout({ title: "選手情報の編集", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 指導者が自チームの選手を削除する確認画面（2026-12-03 本人指示で追加）。
   取り消せない操作のため、削除される関連記録の件数を明示してから実行する
   （チーム削除の確認画面と同じ考え方） */
async function coachDeleteMemberPage(env, team, member, error = "") {
  const cnt = async (table) => {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE member_id = ?`).bind(member.id).first();
    return r ? Number(r.c) : 0;
  };
  const recC = await cnt("records");
  const mealC = await cnt("meal_logs");
  const photoC = await cnt("meal_photos");
  const condC = await cnt("conditioning_logs");
  const trainC = await cnt("training_logs");
  const memoC = await cnt("memos");
  const goalC = await cnt("goals");
  const commentC = await cnt("coach_comments");
  const body = `
  <h2>選手の削除（確認）</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:14.5px;">選手 <b>${esc(member.name)}</b> さんを削除します。</p>
    <p style="font-size:14px;margin-top:10px;">削除すると、この選手の次のデータが<b>すべて完全に削除</b>され、元に戻すことはできません。</p>
    <ul style="font-size:14px;margin:10px 0 0 20px;line-height:1.9;">
      <li>測定記録：${recC}件（追加の測定項目の値も含みます）</li>
      <li>食事記録：${mealC}件（写真 ${photoC}枚も含みます）</li>
      <li>コンディショニング記録：${condC}件</li>
      <li>トレーニング記録：${trainC}件</li>
      <li>のびしろメモ：${memoC}件</li>
      <li>目標：${goalC}件</li>
      <li>指導者からのコメント：${commentC}件</li>
      <li>選手本人のログイン（セッション）</li>
    </ul>
    <p style="font-size:14px;margin-top:12px;">本当に削除する場合は、下のボタンを押してください。</p>
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/coach-delete" onsubmit="return confirm('この選手を削除しますか？関連する記録もすべて削除され、元に戻せません。');" style="margin-top:12px;">
      <button class="btn" type="submit" style="background:#b3261e;">この選手を完全に削除する</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a>　<a href="/t/${esc(team.slug)}/coach">← 指導者画面に戻る</a></p>`;
  return layout({ title: `${member.name} さんの削除`, headerSub: `${team.name}｜指導者専用`, body, badge: teamBadge(team) });
}

/* 選手の完全削除（2026-12-03 本人指示で追加。指導者画面からの選手削除で使う）。
   その選手の関連記録をすべて消す（チーム削除の選手版）。他チーム・他の選手には
   触れない。食事写真は R2 の実体もあわせて消す（チーム削除時の
   deleteMealPhotoObjectsForTeam と同じ考え方） */
async function deleteMemberCompletely(env, team, member) {
  if (env.PHOTOS) {
    const res = await env.DB.prepare("SELECT r2_key FROM meal_photos WHERE member_id = ? AND team_id = ?").bind(member.id, team.id).all();
    for (const r of res.results || []) {
      if (r.r2_key) { try { await env.PHOTOS.delete(String(r.r2_key)); } catch (e) {} }
    }
  }
  await env.DB.prepare("DELETE FROM meal_photos WHERE member_id = ?").bind(member.id).run();
  /* 顔写真も実体（R2／D1）ごと消す（2026-12-03 追加） */
  await deleteProfilePhoto(env, member.id);
  await env.DB.prepare("DELETE FROM meal_logs WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM meal_calories WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM records WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM record_values WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM training_logs WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM training_items WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM conditioning_logs WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM memos WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM coach_comments WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM push_subscriptions WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM goals WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM sessions WHERE member_id = ?").bind(member.id).run();
  await env.DB.prepare("DELETE FROM members WHERE id = ? AND team_id = ?").bind(member.id, team.id).run();
}

/* 同じパスワードの選手が複数いる場合に、本人を選ぶ画面 */
function phoneSelectPage(team, members, token, error = "") {
  const radios = members.map((m) => `<label class="radio-line"><input type="radio" name="member_id" value="${m.id}" required> ${esc(m.name)} さん</label>`).join("");
  const body = `
  <h2>本人を選んでください</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">同じパスワードの選手が複数います（ご家族で同じパスワードを使っている場合など）。ご自身の名前を選んでください。</p>
    <form method="POST" action="/t/${esc(team.slug)}/phone-login/select">
      <input type="hidden" name="token" value="${esc(token)}">
      ${radios}
      <button class="btn" type="submit">この名前でログイン</button>
    </form>
    <p class="note">選べるのは、入力したパスワードで認証できた選手だけです。</p>
  </div>
  <p><a href="/t/${esc(team.slug)}">← 戻る</a></p>`;
  return layout({ title: "本人を選んでください", headerSub: `${team.name}｜のびしろノート`, body, badge: teamBadge(team) });
}

function memberForbiddenPage(team, ownMemberId = null) {
  const body = `
  <h2>他の選手のページは見られません</h2>
  <div class="card">
    <p style="font-size:14px;">個人ページは、登録した本人だけが見られるようになっています（個人情報保護のため）。</p>
    ${ownMemberId ? `<a class="btn" href="/t/${esc(team.slug)}/member/${ownMemberId}">自分の個人ページを開く</a>` : ""}
    <p style="margin-top:12px;"><a href="/t/${esc(team.slug)}">← チームページに戻る</a></p>
  </div>`;
  return layout({ title: "本人以外は見られません", headerSub: `${team.name}｜のびしろノート`, body, badge: teamBadge(team) });
}

function memberDisabledPage(team) {
  const body = `
  <h2>この登録は無効化されています</h2>
  <div class="card">
    <p style="font-size:14px;">この選手の登録は、運営により無効化されているため利用できません。心当たりがない場合は運営にお知らせください。</p>
    <p style="margin-top:12px;"><a href="/t/${esc(team.slug)}">← チームページに戻る</a></p>
  </div>`;
  return layout({ title: "無効化されています", headerSub: `${team.name}｜のびしろノート`, body, badge: teamBadge(team) });
}

async function teamTopPage(env, team, notice = "", ownMemberId = null, loginError = "") {
  /* 個人情報保護のため、チームページには登録済み選手の名前・記録回数を一切表示しない
     （旧仕様の「名前を選んでください」一覧は廃止。自分のページへの導線はパスワードログインに一本化し、
     ログイン済みの場合は自分の個人ページへのリンクだけを出す） */
  /* ログインまわりはトップページと同じ3つの折りたたみセクションにそろえる
     （2026-11-23 本人指示。個人ログイン／指導者ログイン／新規登録。初期状態は閉じるが、
     ログインエラー時とログイン中は「個人ログイン」だけ開いて出す） */
  const loginInner = ownMemberId ? `
    <p style="font-size:14px;">ログインしています。下のボタンから、自分の個人ページを開いてください。</p>
    <a class="btn" href="/t/${esc(team.slug)}/member/${ownMemberId}">自分の個人ページを開く</a>` : `
    ${loginError ? `<div class="error">${esc(loginError)}</div>` : ""}
    <p style="font-size:13.5px;">登録したパスワードを入力してください。ログインすると、自分の個人ページだけが見られます。</p>
    <form method="POST" action="/t/${esc(team.slug)}/phone-login">
      <label>パスワード</label>
      <input name="password" type="password" inputmode="numeric" required autocomplete="current-password" placeholder="登録したパスワードを入力してください">
      <button class="btn" type="submit">ログイン</button>
    </form>
    <p class="note">同じパスワードの選手が複数いる場合は、ログインの途中で自分の名前を選ぶ画面が出ます。</p>`;
  const body = `
  ${notice ? `<div class="ok">${esc(notice)}</div>` : ""}
  ${accSection("sec-login", "個人ログイン", { open: !!loginError || !!ownMemberId }, loginInner)}
  ${accSection("sec-coach-login", "指導者ログイン", {}, `
    <p style="font-size:14px;">指導者の方は、「チームコード」と「指導者コード」の両方を入力して入ってください。選手が知っているチームコードだけでは開けません。</p>
    <a class="btn orange" href="/t/${esc(team.slug)}/coach-login">指導者として入る</a>`)}
  ${accSection("sec-register", "新規登録", {}, `
    <p style="font-size:14px;">まだ登録していない選手は、こちらから個人登録をしてください（名前と電話番号だけです）。</p>
    <a class="btn orange" href="/t/${esc(team.slug)}/register">個人登録をする</a>
    <p class="note">このノートはチーム専用です。</p>`)}
  ${ownMemberId ? `<form method="POST" action="/t/${esc(team.slug)}/member-logout"><button class="btn" type="submit" style="background:#fff;color:#2B2622;border:1px solid var(--line);">選手ログインをログアウト</button></form>` : ""}
  ${accScript()}`;
  return layout({ title: team.name, headerSub: `${team.name}｜のびしろノート`, body, badge: teamBadge(team) });
}

/* 指導者ログイン画面（チームコード＋指導者コードの2コード方式） */
function coachLoginPage(team, error = "") {
  const body = `
  <h2>指導者ログイン</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <p style="font-size:13.5px;">${esc(team.name)} の指導者の方専用の入口です。「チームコード」と「指導者コード」の両方を入力してください。</p>
    <form method="POST" action="/t/${esc(team.slug)}/coach-login">
      <label>チームコード</label>
      <input name="code" type="text" required autocomplete="username">
      <label>指導者コード</label>
      <input name="coach_code" type="text" required autocomplete="current-password">
      <button class="btn" type="submit">指導者として入る</button>
    </form>
    <p class="note">指導者として入ると、指導者画面と全選手の個人ページが見られます（このチームの情報だけです）。</p>
  </div>
  <p><a href="/t/${esc(team.slug)}">← チームページに戻る</a></p>`;
  return layout({ title: "指導者ログイン", headerSub: `${team.name}｜指導者の方専用`, body, badge: teamBadge(team) });
}

/* すでに入室できる状態（指導者セッション中／管理者ログイン中）で指導者ログイン画面を開いたときの案内画面。
   以前は指導者画面へ自動で飛ばしていたが、コード入力を試せないため、自動遷移をやめてこの画面を出す */
function coachAlreadyInPage(team, viaAdmin = false) {
  const body = `
  <h2>指導者ログイン</h2>
  <div class="card">
    <div class="ok">すでに指導者として入室しています。</div>
    <p style="font-size:13.5px;">${esc(team.name)} の指導者画面を、そのまま開けます。</p>
    <p><a class="btn orange" href="/t/${esc(team.slug)}/coach">指導者画面へ進む</a></p>
    <form method="POST" action="/t/${esc(team.slug)}/coach-login-reset" style="margin-top:16px;">
      <button class="btn" type="submit" style="background:#fff;color:#2B2622;border:1px solid var(--line);">ログアウトして、コード入力の画面にする</button>
    </form>
    <p class="note">コード入力（チームコード＋指導者コード）を試したいときは、このボタンからログアウトしてください。${viaAdmin ? "管理者としてログイン中のぶんも、あわせてログアウトします（コード入力の画面を表示するためです）。" : ""}</p>
  </div>
  <p><a href="/t/${esc(team.slug)}">← チームページに戻る</a></p>`;
  return layout({ title: "指導者ログイン", headerSub: `${team.name}｜指導者の方専用`, body, badge: teamBadge(team) });
}

/* 目標は1つに統合して表示する（2026-11-17 ユーザー指示「この目標はもう一緒にしよ」）。
   過去の記録は身体目標（body_goal_type／body_goal_value）と行動目標（action_goals／action_free）に
   分かれて保存されているため、表示側で「／」でつないで1つの目標として見せる */
function goalCombinedText(r) {
  if (!r) return "";
  const parts = [];
  if (r.body_goal_type) parts.push(`${r.body_goal_type}${r.body_goal_value ? `（${r.body_goal_value}）` : ""}`);
  parts.push(...parseActionGoals(r.action_goals));
  if (r.action_free) parts.push(r.action_free);
  return parts.filter(Boolean).join("／");
}

function goalSummaryText(r) {
  return goalCombinedText(r);
}

/* 目標の履歴を1本の時系列に合流させる（2026-11-23 目標の独立化）。
   測定記録に紐づく目標・振り返り（改修前の過去データを含む）と、独立記録（goals）を
   作成日時順に並べる。各イベントの rating／effort は「その時点で書いた、直前の目標への
   振り返り」で、goal／aspiration は「その時点で設定した目標」（records・goals 共通の意味）。
   同じ日時のときは測定記録を先に置く（その直後に目標だけを設定し直したケースで、
   独立記録のほうが新しい扱いになるように） */
function goalEvents(records, goals) {
  const evs = [];
  for (const r of records || []) {
    evs.push({ kind: "record", at: r.created_at, id: r.id, round: r.round, rating: r.prev_rating, effort: r.prev_effort || "", goal: goalCombinedText(r), aspiration: r.aspiration || "", rec: r });
  }
  for (const g of goals || []) {
    evs.push({ kind: "goal", at: g.created_at, id: g.id, round: null, rating: g.prev_rating, effort: g.prev_effort || "", goal: goalCombinedText(g), aspiration: g.aspiration || "", rec: g });
  }
  evs.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.kind === b.kind ? a.id - b.id : (a.kind === "record" ? -1 : 1))));
  return evs;
}

/* 「現在の目標」＝時系列の最後にある、目標か「どうなりたいか」が入っているイベント。
   振り返りだけのイベントでは現在の目標は変わらない */
function currentGoalEvent(evs) {
  for (let i = evs.length - 1; i >= 0; i--) {
    if (evs[i].goal || evs[i].aspiration) return evs[i];
  }
  return null;
}

/* 現在の目標の出所ラベル。測定由来・独立設定のどちらも、設定した日付のR表記で出す
   （2026-11-23 本人指示で、測定由来の「第N回で設定」も日付に統一） */
function goalSetLabel(ev) {
  return `${fmtDateR(ev.at)}に設定`;
}

/* 測定の入力フォーム（2026-11-23 の分離以降は測定値だけ）。
   目標の設定と前回目標の振り返りは、独立した目標フォーム（goalFormPage）へ移した */
async function inputFormPage(env, team, member, error = "", idealVal = null, coachInput = false) {
  const records = await memberRecords(env, member.id);
  /* 理想体重（目標体重）の初期表示：エラーで戻ってきたときは送信値、それ以外は保存済みの現在値。
     神戸国際専用版（2026-12-03 本人指示）：最初の測定の入力欄で理想体重を設定でき、
     入力したその場で目標の摂取カロリー（理想体重×70kcal）が見えるようにする */
  const idealInit = idealVal !== null ? String(idealVal) : (idealWeightOf(member) !== null ? String(idealWeightOf(member)) : "");
  /* 次の回番号は最大の回番号＋1（削除で欠番ができても重ならないように。2026-11-17） */
  const nextRound = records.length ? Math.max(...records.map((r) => Number(r.round) || 0)) + 1 : 1;
  /* チーム共通の追加項目があれば、固定項目の下に任意入力の数値欄として並べる（2026-11-27） */
  const measureItems = await teamMeasureItems(env, team.id);
  const body = `
  <h2>第${nextRound}回 測定シート</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/${coachInput ? "coach-new" : "new"}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      ${coachInput ? `<p class="note" style="margin:0 0 6px;">指導者が、${esc(member.name)} さんの測定値を入力しています。登録すると、その選手の個人ページ・指導者画面・チーム平均に反映されます。</p>` : ""}
      <p class="note" style="margin:0 0 6px;">すべての項目は任意です。測っていない項目は、空欄のままで大丈夫です。</p>
      <label>今回の測定値（結果用紙を見ながら）</label>
      <div class="row">
        <div><input name="height" type="number" step="0.1" min="80" max="230" placeholder="身長 cm"></div>
        <div><input name="weight" type="number" step="0.1" min="0" placeholder="体重 kg"></div>
        <div><input name="muscle" type="number" step="0.1" min="0" placeholder="筋肉量 kg"></div>
      </div>
      <div class="row" style="margin-top:10px;">
        <div><input name="fat_pct" type="number" step="0.1" min="0" placeholder="体脂肪率 %"></div>
        <div><input name="smr_pct" type="number" step="0.1" min="0" placeholder="骨格筋率 %"></div>
        <div><input name="ffmi" type="number" step="0.1" min="0" placeholder="FFMI"></div>
      </div>
      ${measureItemInputsHtml(measureItems)}
      <label>理想体重（目標体重・任意）</label>
      <input name="ideal_weight" id="ideal-weight-input" type="number" step="0.1" min="20" max="200" inputmode="decimal" placeholder="例：75.0" value="${esc(idealInit)}">
      <p class="note" style="margin:2px 0 0;">目標にしたい体重（kg）です。入力すると、下に目標の摂取カロリー（理想体重 × 70kcal）が出ます。</p>
      ${infoDetails("理想体重の扱い", `<p style="font-size:13.5px;margin-top:8px;">登録すると理想体重として保存され、個人ページに目標の摂取カロリーが表示されます。空欄のまま登録すると、${idealWeightOf(member) !== null ? "いま設定されている理想体重は変わりません" : "理想体重は未設定のままです"}（あとからプロフィールでも変更できます）。</p>`)}
      <div id="ideal-cal-preview" style="display:none;margin-top:10px;background:var(--orange-light);border:1.5px solid var(--navy);border-radius:12px;padding:12px 14px;"></div>
      <script>
      (function () {
        var input = document.getElementById("ideal-weight-input");
        var box = document.getElementById("ideal-cal-preview");
        if (!input || !box) return;
        function update() {
          var raw = String(input.value || "").trim();
          if (raw === "") { box.style.display = "none"; box.innerHTML = ""; return; }
          var v = parseFloat(raw);
          if (!isFinite(v) || v < 20 || v > 200) {
            box.style.display = "";
            box.innerHTML = '<p style="font-size:14px;color:#B3261E;">理想体重は20〜200kgの範囲で入力してください。</p>';
            return;
          }
          var kcal = Math.round((v * 70) / 10) * 10;
          box.style.display = "";
          box.innerHTML = '<div style="font-size:13px;font-weight:700;">目標の摂取カロリー（理想体重 × 70kcal）</div>'
            + '<div style="font-size:26px;font-weight:900;margin-top:2px;">約 ' + kcal.toLocaleString("ja-JP") + '<small style="font-size:14px;"> kcal</small></div>'
            + '<p style="font-size:13px;margin-top:4px;">理想体重 ' + v.toFixed(1) + 'kg × 70kcal で計算しています。登録すると、この目標が個人ページに表示されます。</p>';
        }
        input.addEventListener("input", update);
        update();
      })();
      </script>
      <p class="note" style="margin-top:14px;">目標の設定・変更と、前回の目標の振り返りは、個人ページの「目標を設定・変更する」からいつでもできます（この入力とは別です）。</p>
      ${isStandaloneTeam(team) ? "" : `<p class="note" style="margin-top:14px;">もっと詳しく相談したい方は、個人ページ下部の<a href="/t/${esc(team.slug)}/member/${member.id}#eiyou-soudan">栄養相談（Zoom・有料）</a>をご利用ください。</p>`}
      <button class="btn" type="submit">この内容で登録する</button>
      <p class="note">登録した内容は、${coachInput ? "選手" : "あなた"}の個人ページに自動で反映されます。紙のシートは使いません。</p>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: `第${nextRound}回 測定シート`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 測定記録の新規登録（POST の保存処理）。選手本人の入力（/new）と、指導者に
   よる入力（/coach-new）で共用する。検証・保存の内容は両経路で完全に同じで、
   違いは呼び出し側のガードと、エラー時に戻すフォームの向き（coachInput）だけ。
   指導者による測定入力は 2026-12-03 に本人が内容を確認・了承して追加した
   （すでに入っている記録の編集は、当初は選手本人のみだったが、同日の本人
   追加指示で /coach-edit として指導者からもできるようにした） */
async function createMeasurementRecord(env, team, member, request, coachInput) {
  const f = await readForm(request);
  /* 測定値6項目は任意（2026-11-10 ユーザー指示）。
     空欄は未記録として NULL で保存し、入力がある項目だけ従来どおり範囲チェックする。
     睡眠時間・疲労感は2026-11-17 に測定記録から外し、日々の「コンディショニング記録」
     （conditioning_logs）に一本化したため、ここでは扱わない */
  const weight = num(f.weight), muscle = num(f.muscle), fat = num(f.fat_pct), smr = num(f.smr_pct), ffmi = num(f.ffmi), height = num(f.height);
  if (height !== null && (height < 80 || height > 230)) {
    return html(await inputFormPage(env, team, member, "身長は80〜230cmの範囲で入力してください。", null, coachInput), 400);
  }
  /* 理想体重（目標体重）は任意（神戸国際専用版・2026-12-03 本人指示）：測定シートの欄に
     入力があれば members.ideal_weight へ保存する。検証はプロフィール保存時と同じ
     20〜200kg（小数第1位まで）。空欄は「変更しない」（プロフィール保存時の
     「空欄＝未設定に戻す」とは扱いが違うため、フォームの注記でも明示している） */
  const iwRawNew = String(f.ideal_weight || "").trim();
  let idealWeightToSave = null;
  if (iwRawNew !== "") {
    idealWeightToSave = num(iwRawNew);
    if (idealWeightToSave === null || idealWeightToSave < 20 || idealWeightToSave > 200) {
      return html(await inputFormPage(env, team, member, "理想体重は20〜200kgの範囲で入力してください。", iwRawNew, coachInput), 400);
    }
    idealWeightToSave = Math.round(idealWeightToSave * 10) / 10;
  }
  const records = await memberRecords(env, member.id);
  /* 回番号は最大＋1で採番（削除による欠番があっても UNIQUE(member_id, round) と衝突しない） */
  const round = records.length ? Math.max(...records.map((r) => Number(r.round) || 0)) + 1 : 1;
  /* 記録の項目はすべて任意（2026-11-17 ユーザー指示「数値だけ入力するときもある」）。
     極端には全項目が空でも回の登録自体はできる。
     目標・振り返りは 2026-11-23 の分離以降このフォームでは扱わないため、
     目標まわりの列は空（既定値）で登録する。目標は goals テーブルで独立に管理する。
     メモ欄もフォームから外してある（2026-11-14 ユーザー指示）。新規の回はメモなしで登録し、
     メモは独立機能（memos テーブル）からのみ書く。lecture_note 列は過去データ用に残す */
  const insRec = await env.DB.prepare(
    `INSERT INTO records (team_id, member_id, round, weight, muscle, fat_pct, smr_pct, ffmi, height, prev_rating, prev_effort,
                          body_goal_type, body_goal_value, action_goals, action_free, aspiration, consult, lecture_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    team.id, member.id, round, weight, muscle, fat, smr, ffmi, height, null,
    "", "", "",
    JSON.stringify([]), "",
    "", "",
    "", nowIso()
  ).run();
  /* チーム共通の追加項目の値もあわせて保存する（2026-11-27。空欄の項目は未記録） */
  await saveRecordValues(env, team, member.id, insRec.meta.last_row_id, f);
  /* 理想体重が入力されていれば、選手の理想体重として保存する（神戸国際専用版） */
  if (idealWeightToSave !== null) {
    await env.DB.prepare("UPDATE members SET ideal_weight = ? WHERE id = ?").bind(idealWeightToSave, member.id).run();
  }
  return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent(`${fmtDateR(nowIso())}の記録を登録しました`)}`);
}

/* 過去の記録の編集（選手本人のみ。2026-11-09 ユーザー指示「一回間違えた時に変えられないと困る」）。
   回の番号・並び順は変えず、その回の測定値だけを上書きする。
   2026-11-23 の目標分離以降、編集フォームは測定値だけを扱い、保存時も目標まわりの列
   （prev_rating／prev_effort／body_goal_type／body_goal_value／action_goals／action_free／
   aspiration）には一切触らない。改修前に測定記録へ保存された目標・振り返りは、
   そのまま残って履歴に表示され続ける（目標の変更は独立した目標フォームで行う） */
function formValuesFromRecord(r) {
  const numStr = (v) => (v === null || v === undefined || v === "" ? "" : String(v));
  return {
    weight: numStr(r.weight), height: numStr(r.height), muscle: numStr(r.muscle), fat_pct: numStr(r.fat_pct),
    smr_pct: numStr(r.smr_pct), ffmi: numStr(r.ffmi),
  };
}

function formValuesFromForm(f) {
  return {
    weight: String(f.weight ?? ""), height: String(f.height ?? ""), muscle: String(f.muscle ?? ""), fat_pct: String(f.fat_pct ?? ""),
    smr_pct: String(f.smr_pct ?? ""), ffmi: String(f.ffmi ?? ""),
  };
}

async function editFormPage(env, team, member, record, error = "", vals = null, customVals = null, coachEdit = false) {
  const v = vals || formValuesFromRecord(record);
  /* チーム共通の追加項目も、固定項目と同じくこのフォームで直せる（2026-11-27）。
     初期値は record_values の保存値。エラーで戻ってきたときは customVals（送信値）を優先する */
  const measureItems = await teamMeasureItems(env, team.id);
  let cv = customVals;
  if (!cv) {
    const vm = await recordValuesMap(env, member.id);
    cv = vm.get(Number(record.id)) || new Map();
  }
  const body = `
  <h2>${fmtDateR(record.created_at)}の記録を編集</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/${coachEdit ? "coach-edit" : "edit"}/${record.id}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      ${coachEdit ? `<p class="note" style="margin:0 0 6px;">指導者が、${esc(member.name)} さんの測定記録を編集しています。保存すると、その選手の個人ページ・指導者画面・チーム平均に反映されます。</p>` : ""}
      <p class="note" style="margin:0 0 6px;">すべての項目は任意です。空欄にした項目は未記録になります。</p>
      <label>この回の測定値（結果用紙を見ながら）</label>
      <div class="row">
        <div><input name="height" type="number" step="0.1" min="80" max="230" placeholder="身長 cm" value="${esc(v.height)}"></div>
        <div><input name="weight" type="number" step="0.1" min="0" placeholder="体重 kg" value="${esc(v.weight)}"></div>
        <div><input name="muscle" type="number" step="0.1" min="0" placeholder="筋肉量 kg" value="${esc(v.muscle)}"></div>
      </div>
      <div class="row" style="margin-top:10px;">
        <div><input name="fat_pct" type="number" step="0.1" min="0" placeholder="体脂肪率 %" value="${esc(v.fat_pct)}"></div>
        <div><input name="smr_pct" type="number" step="0.1" min="0" placeholder="骨格筋率 %" value="${esc(v.smr_pct)}"></div>
        <div><input name="ffmi" type="number" step="0.1" min="0" placeholder="FFMI" value="${esc(v.ffmi)}"></div>
      </div>
      ${measureItemInputsHtml(measureItems, cv)}
      <p class="note" style="margin-top:14px;">ここで直せるのは測定値だけです。${coachEdit ? "目標の設定・変更は選手本人が行います" : "目標の設定・変更は、個人ページの「目標を設定・変更する」から行ってください"}（この保存では目標は変わりません）。</p>
      ${isStandaloneTeam(team) ? "" : `<p class="note" style="margin-top:14px;">もっと詳しく相談したい方は、個人ページ下部の<a href="/t/${esc(team.slug)}/member/${member.id}#eiyou-soudan">栄養相談（Zoom・有料）</a>をご利用ください。</p>`}
      <button class="btn" type="submit">この内容で保存する</button>
      <p class="note">保存すると、${fmtDateR(record.created_at)}の記録は新しい内容に書き換わります。</p>
    </form>
  </div>
  ${coachEdit ? "" : `<div class="card" style="margin-top:14px;">
    <p style="font-size:14px;font-weight:800;">この回を削除する</p>
    <p class="note">削除すると、この回の測定値・目標・振り返りは元に戻せません。残りの回の番号は振り直さず、欠番のままになります。</p>
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/delete/${record.id}" onsubmit="return confirm('${fmtDateR(record.created_at)}の記録を削除しますか？元に戻せません。');" style="margin-top:8px;">
      <button class="btn" type="submit" style="background:#fff;color:#B3261E;border:1px solid #B3261E;">この回を削除する</button>
    </form>
  </div>`}
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: `${fmtDateR(record.created_at)}の記録を編集`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 測定記録の編集（POST の保存処理）。選手本人の編集（/edit）と、指導者に
   よる編集（/coach-edit）で共用する。検証・保存の内容は両経路で完全に同じで、
   違いは呼び出し側のガードと、エラー時に戻すフォームの向き（coachEdit）だけ。
   指導者による測定記録の編集は 2026-12-03 に本人が追加指示した（記録の削除は
   従来どおり選手本人のみで、指導者用フォームには削除の導線を出さない） */
async function updateMeasurementRecord(env, team, member, record, request, coachEdit) {
  const f = await readForm(request);
  const vals = formValuesFromForm(f);
  /* 測定値6項目は任意（新規入力と同じ扱い）。空欄は未記録として NULL で保存する。
     睡眠時間・疲労感はコンディショニング記録へ一本化したため、ここでは扱わない。
     records 側に残っている過去の値（移行元）も、UPDATE の対象に含めずそのまま保持する */
  const weight = num(f.weight), muscle = num(f.muscle), fat = num(f.fat_pct), smr = num(f.smr_pct), ffmi = num(f.ffmi), height = num(f.height);
  if (height !== null && (height < 80 || height > 230)) {
    /* エラーで戻すときは、追加項目の送信値もそのまま表示し直す（入力が消えないように） */
    const customVals = new Map();
    for (const it of await teamMeasureItems(env, team.id)) {
      const s = String(f[`mval_${it.id}`] ?? "");
      if (s !== "") customVals.set(Number(it.id), s);
    }
    return html(await editFormPage(env, team, member, record, "身長は80〜230cmの範囲で入力してください。", vals, customVals, coachEdit), 400);
  }
  /* 記録の項目はすべて任意（新規入力と同じ扱い。2026-11-17）。
     空欄にした測定値は未記録（NULL）に戻る。
     2026-11-23 の目標分離以降、編集は測定値だけを対象にし、目標まわりの列
     （prev_rating／prev_effort／body_goal_type／body_goal_value／action_goals／
     action_free／aspiration）には一切触らない。改修前にその回へ保存された
     目標・振り返りはそのまま残り、測定の編集で目標が変わることはない。
     lecture_note・consult も従来どおり UPDATE 対象から外して過去データを保持する */
  await env.DB.prepare(
    `UPDATE records SET weight = ?, muscle = ?, fat_pct = ?, smr_pct = ?, ffmi = ?, height = ?
     WHERE id = ? AND member_id = ?`
  ).bind(
    weight, muscle, fat, smr, ffmi, height,
    record.id, member.id
  ).run();
  /* チーム共通の追加項目の値もあわせて保存し直す（2026-11-27。空欄にした項目は未記録に戻る） */
  await saveRecordValues(env, team, member.id, record.id, f);
  return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent(`${fmtDateR(record.created_at)}の記録を修正しました`)}`);
}

/* 目標の設定・変更フォーム（2026-11-23 ユーザー指示で測定入力から分離）。
   測定とは別に、個人ページからいつでも開ける。いまの目標がある場合は、まずその振り返り
   （達成度＝星5段階・任意／工夫したこと）を書く欄を出し、その下で新しい目標を設定する。
   保存は goals テーブルへの新規登録のみで、測定記録には一切触らない。
   振り返りだけ（新しい目標は空）でも登録でき、その場合は「現在の目標」は変わらない */
async function goalFormPage(env, team, member, error = "", vals = null) {
  const records = await memberRecords(env, member.id);
  const goals = await memberGoals(env, member.id);
  const cur = currentGoalEvent(goalEvents(records, goals));
  const v = vals || { prev_rating: "", prev_effort: "", body_goal: "", aspiration: "" };
  let reflectSection = "";
  if (cur) {
    reflectSection = `
    <label>いまの目標は、どれくらいできましたか？（振り返り・任意）</label>
    <div class="card" style="background:var(--orange-light);border-color:var(--navy);margin-bottom:6px;">
      <p style="font-size:13.5px;font-weight:700;">いまの目標（${esc(goalSetLabel(cur))}）</p>
      <p style="font-size:13.5px;">${esc(cur.goal) || "（目標の記録なし）"}</p>
      ${cur.aspiration ? `<p style="font-size:13.5px;">目標を達成したら、どうなりたいか：「${esc(cur.aspiration)}」</p>` : ""}
    </div>
    ${[5, 4, 3, 2, 1].map((rv) => `<label class="radio-line"><input type="radio" name="prev_rating" value="${rv}" ${String(v.prev_rating) === String(rv) ? "checked" : ""}> <span class="stars">${stars(rv)}</span> ${RATING_LABELS[rv]}</label>`).join("")}
    <label>工夫したこと・変わったこと</label>
    <textarea name="prev_effort" rows="2" placeholder="例：朝はおにぎりを2個に増やした">${esc(v.prev_effort)}</textarea>`;
  }
  const body = `
  <h2>目標の設定</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/goal">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      ${reflectSection}
      <label>次の測定までの目標（自分の言葉で書いてください）</label>
      <textarea name="body_goal" rows="2" placeholder="例：体重を1kg増やすために、朝ごはんに卵と納豆を足す／筋肉量を増やすために、練習後30分以内に補食をとる など。目標と、そのためにすることを1文で書いてください">${esc(v.body_goal)}</textarea>
      <label>目標を達成したら、どうなりたいですか？</label>
      <textarea name="aspiration" rows="2" placeholder="例：レギュラーで試合に出たい">${esc(v.aspiration)}</textarea>
      <button class="btn" type="submit">この内容で設定する</button>
      <p class="note">設定した目標は、個人ページの「現在の目標」に反映されます。測定の記録は変わりません。</p>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: "目標の設定", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 測定推移グラフ（2026-11-09 改善）：項目ごとに1本の線で表示し、ボタンで切り替える。
   以前は体重と筋肉量を1つのグラフに重ねていて、単位も増減幅も違うため見づらかった。
   サーバー側は初期表示（体重）を chartSvg で描き、切り替えはページ内スクリプトの
   drawChart が同じ描画仕様（座標・目盛りの計算）で描き替える。
   JavaScript が無効な環境では、体重のグラフと数値表がそのまま残る（ボタンは noscript で隠す）。
   2026-11-23 本人指示で、項目ごとに「値が入っている記録だけ」を抽出して線をつなぐ形に変更。
   以前は横軸を全記録の回で共通にし、未記録の回で線を切っていたため、項目によっては
   線が飛び飛びになっていた。抽出した点は等間隔に並べる。
   横軸ラベルは、当初は実際の回（第N回）を出していたが、2026-11-23 本人指示
   「第何回じゃなくて日付にしたほうがわかりやすい」で測定日（R表記）に変更した。
   同じ日の記録が複数あるときだけ、判別のために回番号を併記する（recordDateLabel）。
   2026-11-26 本人指摘「日付がかぶってみにくい」を受け、横軸ラベルは日付と回番号の
   2段組（recordDateParts）に変更し、両端の見切れ対策としてプロット範囲とラベル位置を
   調整した。推移表の列見出しも同じ2段組にそろえている */
/* 並び順は身長→体重→筋肉量→体脂肪率→除脂肪量→骨格筋率→FFMI
   （2026-11-10 ユーザー指示で身長を先頭に。除脂肪量は 2026-11-27 本人指示
   「除脂肪量は体脂肪率の次に出しといて」で、体脂肪率の直後へ移動した）。
   グラフの初期表示だけは従来どおり体重（タブの並びと初期表示は別々に扱う） */
const CHART_METRICS = [
  { key: "height", label: "身長", unit: "cm" },
  { key: "weight", label: "体重", unit: "kg" },
  { key: "muscle", label: "筋肉量", unit: "kg" },
  { key: "fat_pct", label: "体脂肪率", unit: "%" },
  { key: "ffm", label: "除脂肪量", unit: "kg" },
  { key: "smr_pct", label: "骨格筋率", unit: "%" },
  { key: "ffmi", label: "FFMI", unit: "" },
];
const CHART_DEFAULT_METRIC = CHART_METRICS.find((m) => m.key === "weight");

function chartSvg(records, metric, valuesByRecord = new Map()) {
  /* 横軸ラベルは日付（1段目）＋回番号（2段目・小）の2段組（2026-11-26 本人指摘で変更）。
     1行の長いラベルだと同日複数記録で隣と重なり、両端は見切れていた。
     プロット範囲の左右を少し内側に寄せ、ラベル位置も端でクランプして見切れを防ぐ */
  const W = 320, H = 148, left = 48, right = 296, top = 24, bottom = 104;
  /* 項目ごとに独立した系列にする：その項目の値が入っている記録だけを抽出して点を打ち、
     抽出した点を等間隔に並べて連続した線でつなぐ（2026-11-23 本人指示） */
  const dateCounts = sameDateCounts(records);
  const pts = [];
  records.forEach((r) => {
    /* 除脂肪量だけはレコードの列ではなく体重・体脂肪率からの自動計算（ffmOf）。
       チーム共通の追加項目は records の列ではないため、record_values のマップから引く */
    let v;
    if (metric.key === "ffm") v = ffmOf(r);
    else if (metric.customId) {
      const vm = valuesByRecord.get(Number(r.id));
      v = vm && vm.has(metric.customId) ? vm.get(metric.customId) : null;
    } else v = num(r[metric.key]);
    if (v !== null) {
      const parts = recordDateParts(r, dateCounts);
      pts.push({ round: r.round, v, date: parts.date, sub: parts.round });
    }
  });
  const n = pts.length;
  const xs = pts.map((_, j) => (n === 1 ? (left + right) / 2 : left + (right - left) * (j / (n - 1))));
  if (!pts.length) {
    return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;" role="img" aria-label="${esc(metric.label)}の推移グラフ"><text x="160" y="72" text-anchor="middle" font-size="12" fill="#2B2622">データがありません</text></svg>`;
  }
  const vals = pts.map((p) => p.v);
  const min = Math.min(...vals), max = Math.max(...vals);
  const range = max - min;
  const pad = range > 0 ? range * 0.18 : Math.max(0.5, Math.abs(max) * 0.05);
  const aMin = min - pad, aMax = max + pad;
  const Y = (v) => top + (bottom - top) * (1 - (v - aMin) / (aMax - aMin));
  const grid = [aMax, (aMin + aMax) / 2, aMin].map((gv) => {
    const y = Y(gv);
    return `<line x1="${left}" y1="${y.toFixed(0)}" x2="${right}" y2="${y.toFixed(0)}" stroke="#E3E3EC"/><text x="${left - 6}" y="${(y + 3).toFixed(0)}" text-anchor="end" font-size="9" fill="#2B2622">${fmt1(gv)}</text>`;
  }).join("");
  /* 抽出した点はすべて1本の線でつなぐ（未入力の回があっても線は途切れない） */
  const line = pts.length >= 2
    ? `<polyline points="${pts.map((p, j) => `${xs[j].toFixed(0)},${Y(p.v).toFixed(0)}`).join(" ")}" fill="none" stroke="#F2A65A" stroke-width="3"/>`
    : "";
  const dots = pts.map((p, j) => `<circle cx="${xs[j].toFixed(0)}" cy="${Y(p.v).toFixed(0)}" r="4" fill="#F2A65A" stroke="#fff" stroke-width="1.5"/>`).join("");
  const vlabels = pts.map((p, j) => `<text x="${xs[j].toFixed(0)}" y="${(Y(p.v) - 9).toFixed(0)}" text-anchor="middle" font-size="10" font-weight="700" fill="#2B2622">${fmt1(p.v)}</text>`).join("");
  /* 横軸ラベル：1段目＝日付、2段目＝回番号（同日複数記録のときだけ）。両端は内側にクランプして見切れ防止 */
  const xlabels = pts.map((p, j) => {
    const lx = Math.min(Math.max(xs[j], 26), W - 26);
    const sub = p.sub ? `<text x="${lx.toFixed(0)}" y="137" text-anchor="middle" font-size="8.5" fill="#767684">${esc(p.sub)}</text>` : "";
    return `<text x="${lx.toFixed(0)}" y="122" text-anchor="middle" font-size="9.5" fill="#2B2622">${esc(p.date)}</text>${sub}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;" role="img" aria-label="${esc(metric.label)}の推移グラフ">
    ${grid}
    <line x1="${left}" y1="${top - 6}" x2="${left}" y2="${bottom}" stroke="#DDD"/><line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="#DDD"/>
    ${line}
    ${dots}
    ${vlabels}
    ${xlabels}
  </svg>`;
}

function chartSection(records, measureItems = [], valuesByRecord = new Map()) {
  if (!records.length) return "";
  const dateCounts = sameDateCounts(records);
  /* 切替タブは固定項目＋除脂肪量＋チーム共通の追加項目（登録順）。
     追加項目のキーは cm_<項目ID> とし、値は DATA 側に項目ごとの列として埋め込む */
  const metrics = [...CHART_METRICS, ...(measureItems || []).map((it) => ({ key: `cm_${it.id}`, customId: Number(it.id), label: it.name, unit: it.unit || "" }))];
  const data = records.map((r) => {
    const parts = recordDateParts(r, dateCounts);
    const o = {
      round: r.round,
      date: parts.date,
      sub: parts.round,
      weight: num(r.weight),
      height: num(r.height),
      muscle: num(r.muscle),
      fat_pct: num(r.fat_pct),
      smr_pct: num(r.smr_pct),
      ffmi: num(r.ffmi),
      ffm: ffmOf(r),
    };
    const vm = valuesByRecord.get(Number(r.id));
    for (const it of measureItems || []) {
      o[`cm_${it.id}`] = vm && vm.has(Number(it.id)) ? vm.get(Number(it.id)) : null;
    }
    return o;
  });
  const tabs = metrics.map((m) => `<button type="button" class="chart-tab${m.key === CHART_DEFAULT_METRIC.key ? " active" : ""}" data-metric="${m.key}" aria-pressed="${m.key === CHART_DEFAULT_METRIC.key ? "true" : "false"}">${esc(m.label)}</button>`).join("");
  return `
      <div class="chart-tabs">${tabs}</div>
      <div id="chart-box">${chartSvg(records, CHART_DEFAULT_METRIC, valuesByRecord)}</div>
      <p class="note" id="chart-note">体重（kg）の推移です。新しい回を入力すると、ここに点が増えます。</p>
      <noscript><style>.chart-tabs{display:none;}</style></noscript>
      <script>
      (function () {
        var DATA = ${JSON.stringify(data)};
        var METRICS = ${JSON.stringify(metrics)};
        function f1(v) { return (Math.round(v * 10) / 10).toFixed(1); }
        function drawChart(key) {
          var metric = METRICS[0];
          for (var k = 0; k < METRICS.length; k++) { if (METRICS[k].key === key) metric = METRICS[k]; }
          var W = 320, H = 148, left = 48, right = 296, top = 24, bottom = 104;
          /* 項目ごとに、値が入っている記録だけを抽出して点を打つ（サーバー側 chartSvg と同じ仕様） */
          var pts = [];
          DATA.forEach(function (r) {
            var v = r[metric.key];
            if (v !== null && v !== undefined && isFinite(v)) pts.push({ round: r.round, v: Number(v), date: r.date, sub: r.sub });
          });
          var n = pts.length;
          var xs = [];
          for (var j2 = 0; j2 < n; j2++) xs.push(n === 1 ? (left + right) / 2 : left + (right - left) * (j2 / (n - 1)));
          if (!pts.length) return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;" role="img"><text x="160" y="72" text-anchor="middle" font-size="12" fill="#2B2622">データがありません</text></svg>';
          var vals = pts.map(function (p) { return p.v; });
          var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
          var range = max - min;
          var pad = range > 0 ? range * 0.18 : Math.max(0.5, Math.abs(max) * 0.05);
          var aMin = min - pad, aMax = max + pad;
          function Y(v) { return top + (bottom - top) * (1 - (v - aMin) / (aMax - aMin)); }
          var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;" role="img">';
          [aMax, (aMin + aMax) / 2, aMin].forEach(function (gv) {
            var y = Math.round(Y(gv));
            s += '<line x1="' + left + '" y1="' + y + '" x2="' + right + '" y2="' + y + '" stroke="#E3E3EC"/><text x="' + (left - 6) + '" y="' + (y + 3) + '" text-anchor="end" font-size="9" fill="#2B2622">' + f1(gv) + '</text>';
          });
          s += '<line x1="' + left + '" y1="' + (top - 6) + '" x2="' + left + '" y2="' + bottom + '" stroke="#DDD"/><line x1="' + left + '" y1="' + bottom + '" x2="' + right + '" y2="' + bottom + '" stroke="#DDD"/>';
          /* 抽出した点はすべて1本の線でつなぐ（未入力の回があっても線は途切れない） */
          if (pts.length >= 2) {
            s += '<polyline points="' + pts.map(function (p, j) { return Math.round(xs[j]) + ',' + Math.round(Y(p.v)); }).join(' ') + '" fill="none" stroke="#F2A65A" stroke-width="3"/>';
          }
          pts.forEach(function (p, j) {
            s += '<circle cx="' + Math.round(xs[j]) + '" cy="' + Math.round(Y(p.v)) + '" r="4" fill="#F2A65A" stroke="#fff" stroke-width="1.5"/>';
          });
          pts.forEach(function (p, j) {
            s += '<text x="' + Math.round(xs[j]) + '" y="' + Math.round(Y(p.v) - 9) + '" text-anchor="middle" font-size="10" font-weight="700" fill="#2B2622">' + f1(p.v) + '</text>';
            /* 横軸ラベルは2段組（サーバー側 chartSvg と同じ仕様）。両端はクランプして見切れ防止 */
            var lx = Math.min(Math.max(xs[j], 26), W - 26);
            s += '<text x="' + lx + '" y="122" text-anchor="middle" font-size="9.5" fill="#2B2622">' + p.date + '</text>';
            if (p.sub) s += '<text x="' + lx + '" y="137" text-anchor="middle" font-size="8.5" fill="#767684">' + p.sub + '</text>';
          });
          s += '</svg>';
          return s;
        }
        var box = document.getElementById('chart-box');
        var note = document.getElementById('chart-note');
        var tabs = document.querySelectorAll('.chart-tab');
        function select(key, btn) {
          var metric = METRICS[0];
          for (var k = 0; k < METRICS.length; k++) { if (METRICS[k].key === key) metric = METRICS[k]; }
          if (box) box.innerHTML = drawChart(key);
          if (note) note.textContent = metric.label + (metric.unit ? '（' + metric.unit + '）' : '') + 'の推移です。新しい回を入力すると、ここに点が増えます。';
          for (var i = 0; i < tabs.length; i++) {
            var on = tabs[i] === btn;
            if (on) { tabs[i].classList.add('active'); } else { tabs[i].classList.remove('active'); }
            tabs[i].setAttribute('aria-pressed', on ? 'true' : 'false');
          }
        }
        for (var j = 0; j < tabs.length; j++) {
          (function (tab) {
            tab.addEventListener('click', function () { select(tab.getAttribute('data-metric'), tab); });
          })(tabs[j]);
        }
      })();
      </script>`;
}

/* ================= トレーニング記録 =================
   測定回の入力とは独立した記録（2026-11-09 ユーザー決定）。
   選手本人が日付つきでいつでも追加でき、個人ページに種目ごとの
   「現在のベスト」と推移グラフ（横軸は日付）で表示する。
   ベストの定義：跳躍・筋力・スイングは最大値、走は最小値（最速）。
   種目は固定7種目（ユーザーが指定）。数値は種目ごとの常識的な範囲で検証する。
   2026-11-10 追加：選手が自分の種目も追加できる（training_items、選手専用）。
   追加種目のベストの向きは単位から自動判定し、選手には選ばせない。 */
const TRAINING_ITEMS = [
  { key: "vertical_jump", label: "垂直跳び", unit: "cm", best: "max", min: 5, max: 150 },
  { key: "squat", label: "スクワット", unit: "kg", best: "max", min: 1, max: 500 },
  { key: "deadlift", label: "デッドリフト", unit: "kg", best: "max", min: 1, max: 500 },
  { key: "bench_press", label: "ベンチプレス", unit: "kg", best: "max", min: 1, max: 500 },
  { key: "swing_speed", label: "スイングスピード", unit: "km/h", best: "max", min: 30, max: 200 },
  { key: "sprint50", label: "50m走", unit: "秒", best: "min", min: 2, max: 60 },
  { key: "sprint30", label: "30m走", unit: "秒", best: "min", min: 2, max: 60 },
];

function trainingItem(key) {
  return TRAINING_ITEMS.find((t) => t.key === key) || null;
}

/* ===== 選手が追加した種目（カスタム種目） =====
   固定7種目に加えて、選手本人が自分の種目を追加できる（2026-11-10 ユーザー承認）。
   追加種目はその選手専用。ベストの向きは選手に選ばせず、単位から自動判定する：
   時間系の単位（秒・分・時間など）は「小さい方がベスト（最速）」、それ以外は「大きい方がベスト」。
   記録は training_logs.item に 'custom:<training_items.id>' というキーで保存し、
   表示側では固定種目と同じ descriptor 形式（{key,label,unit,best,min,max}）にそろえて扱う */
const CUSTOM_UNIT_PRESETS = ["kg", "cm", "m", "秒", "分", "km/h", "回", "点", "本", "個"];
const TIME_UNITS = new Set(["秒", "分", "時間", "s", "sec", "secs", "second", "seconds", "min", "mins", "minute", "minutes", "h", "hr", "hour", "hours"]);

function customItemBest(unit) {
  return TIME_UNITS.has(String(unit || "").trim().toLowerCase()) ? "min" : "max";
}

function customItemDescriptor(row) {
  return {
    key: `custom:${row.id}`,
    id: Number(row.id),
    label: String(row.name || ""),
    unit: String(row.unit || ""),
    best: customItemBest(row.unit),
    min: 0,
    max: 1000000000,
    custom: true,
  };
}

async function memberCustomItemRows(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM training_items WHERE member_id = ? ORDER BY id ASC").bind(memberId).all();
  return res.results || [];
}

async function getCustomTrainingItem(env, memberId, itemId) {
  return env.DB.prepare("SELECT * FROM training_items WHERE id = ? AND member_id = ?").bind(itemId, memberId).first();
}

/* その選手が使える種目の descriptor 一覧（固定7種目＋本人が追加した種目） */
async function memberTrainingItems(env, memberId) {
  const rows = await memberCustomItemRows(env, memberId);
  return [...TRAINING_ITEMS, ...rows.map(customItemDescriptor)];
}

function findTrainingItem(items, key) {
  return (items || []).find((t) => t.key === key) || null;
}

/* 追加種目の入力検証：種目名（必須・30文字まで）と単位（必須・12文字まで）。
   固定種目と同じ名前や、自分の追加種目同士の同名は受け付けない */
function parseTrainingItemForm(f, customRows, editingId = null) {
  const name = String(f.name || "").trim();
  const unit = String(f.unit || "").trim();
  if (!name) return { error: "種目名を入力してください。" };
  if (Array.from(name).length > 30) return { error: "種目名は30文字以内で入力してください。" };
  if (!unit) return { error: "単位を入力してください（例：kg、cm、秒、回）。" };
  if (Array.from(unit).length > 12) return { error: "単位は12文字以内で入力してください。" };
  if (TRAINING_ITEMS.some((t) => t.label === name)) {
    return { error: `「${name}」は最初から用意されている種目です。そちらをお使いください。` };
  }
  if ((customRows || []).some((r) => String(r.name || "").trim() === name && Number(r.id) !== Number(editingId))) {
    return { error: "その種目はすでに追加されています。" };
  }
  return { name, unit };
}

async function memberTrainingLogs(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM training_logs WHERE member_id = ? ORDER BY log_date ASC, id ASC").bind(memberId).all();
  return res.results || [];
}

async function getTrainingLog(env, memberId, logId) {
  return env.DB.prepare("SELECT * FROM training_logs WHERE id = ? AND member_id = ?").bind(logId, memberId).first();
}

/* トレーニング数値の表示（秒数など小数第2位まで残し、末尾の0は落とす） */
function fmtTrain(v) {
  const n = num(v);
  return n === null ? "—" : String(Math.round(n * 100) / 100);
}

function todayJst() {
  const j = new Date(Date.now() + 9 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, "0");
  return `${j.getUTCFullYear()}-${p(j.getUTCMonth() + 1)}-${p(j.getUTCDate())}`;
}

function fmtLogDate(dstr) {
  return String(dstr || "").replaceAll("-", "/");
}

function shortLogDate(dstr) {
  const parts = String(dstr || "").split("-");
  if (parts.length !== 3) return String(dstr || "");
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

function validLogDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

async function parseTrainingForm(env, memberId, f) {
  const items = await memberTrainingItems(env, memberId);
  const item = findTrainingItem(items, String(f.item || ""));
  if (!item) return { error: "種目を選んでください。" };
  const date = String(f.log_date || "").trim();
  if (!validLogDate(date)) return { error: "日付を正しく入力してください。" };
  const value = num(f.value);
  if (value === null || value <= 0) return { error: "記録の数値を入力してください。" };
  if (value < item.min || value > item.max) {
    return { error: item.custom
      ? `${item.label}の数値が大きすぎます。入力をご確認ください。`
      : `${item.label}の数値は ${item.min}〜${item.max} ${item.unit} の範囲で入力してください。` };
  }
  return { item, date, value };
}

/* 一括入力の検証（2026-12-06 本人指示で追加）：日付1つ＋全種目の入力欄から、
   数値が入っている種目だけを記録対象にする。検証ルールは1件ずつの入力
   （parseTrainingForm）とそろえる。全欄空欄はエラーにする */
function parseTrainingBulkForm(f, items) {
  const date = String(f.log_date || "").trim();
  if (!validLogDate(date)) return { error: "日付を正しく入力してください。" };
  const entries = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const raw = String(f[`bulk_value_${i}`] ?? "").trim();
    if (raw === "") continue;
    const value = num(raw);
    if (value === null || value <= 0) {
      return { error: `${item.label}の数値を正しく入力してください。` };
    }
    if (value < item.min || value > item.max) {
      return { error: item.custom
        ? `${item.label}の数値が大きすぎます。入力をご確認ください。`
        : `${item.label}の数値は ${item.min}〜${item.max} ${item.unit} の範囲で入力してください。` };
    }
    entries.push({ item, value });
  }
  if (!entries.length) return { error: "どれか1つ以上の種目に、記録の数値を入力してください。" };
  return { date, entries };
}

/* トレーニング推移グラフ（測定グラフと同じ描画仕様。横軸は日付、点は記録1件ごと） */
function trainingChartSvg(entries, item) {
  const W = 320, H = 140, left = 44, right = 308, top = 24, bottom = 106;
  const n = entries.length;
  const xs = entries.map((_, i) => (n === 1 ? (left + right) / 2 : left + (right - left) * (i / (n - 1))));
  const pts = [];
  entries.forEach((e, i) => {
    const v = num(e.value);
    if (v !== null) pts.push({ i, date: e.log_date, v });
  });
  if (!pts.length) {
    return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;" role="img" aria-label="${esc(item.label)}の推移グラフ"><text x="160" y="72" text-anchor="middle" font-size="12" fill="#2B2622">データがありません</text></svg>`;
  }
  const vals = pts.map((p) => p.v);
  const min = Math.min(...vals), max = Math.max(...vals);
  const range = max - min;
  const pad = range > 0 ? range * 0.18 : Math.max(0.5, Math.abs(max) * 0.05);
  const aMin = min - pad, aMax = max + pad;
  const Y = (v) => top + (bottom - top) * (1 - (v - aMin) / (aMax - aMin));
  const grid = [aMax, (aMin + aMax) / 2, aMin].map((gv) => {
    const y = Y(gv);
    return `<line x1="${left}" y1="${y.toFixed(0)}" x2="${right}" y2="${y.toFixed(0)}" stroke="#E3E3EC"/><text x="${left - 6}" y="${(y + 3).toFixed(0)}" text-anchor="end" font-size="9" fill="#2B2622">${fmtTrain(gv)}</text>`;
  }).join("");
  const line = pts.length >= 2
    ? `<polyline points="${pts.map((p) => `${xs[p.i].toFixed(0)},${Y(p.v).toFixed(0)}`).join(" ")}" fill="none" stroke="#F2A65A" stroke-width="3"/>`
    : "";
  const dots = pts.map((p) => `<circle cx="${xs[p.i].toFixed(0)}" cy="${Y(p.v).toFixed(0)}" r="4" fill="#F2A65A" stroke="#fff" stroke-width="1.5"/>`).join("");
  const vlabels = pts.map((p) => `<text x="${xs[p.i].toFixed(0)}" y="${(Y(p.v) - 9).toFixed(0)}" text-anchor="middle" font-size="10" font-weight="700" fill="#2B2622">${fmtTrain(p.v)}</text>`).join("");
  const xlabels = pts.map((p) => `<text x="${xs[p.i].toFixed(0)}" y="124" text-anchor="middle" font-size="10" fill="#2B2622">${esc(shortLogDate(p.date))}</text>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;" role="img" aria-label="${esc(item.label)}の推移グラフ">
    ${grid}
    <line x1="${left}" y1="${top - 6}" x2="${left}" y2="${bottom}" stroke="#DDD"/><line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="#DDD"/>
    ${line}
    ${dots}
    ${vlabels}
    ${xlabels}
  </svg>`;
}

function trainingChartSection(logs, items) {
  const present = (items || TRAINING_ITEMS).filter((t) => logs.some((l) => l.item === t.key));
  if (!present.length) return "";
  const data = {};
  for (const t of present) {
    data[t.key] = logs.filter((l) => l.item === t.key).map((l) => ({ d: shortLogDate(l.log_date), v: num(l.value) }));
  }
  const first = present[0];
  const firstEntries = logs.filter((l) => l.item === first.key);
  const tabs = present.map((t, i) => `<button type="button" class="tchart-tab${i === 0 ? " active" : ""}" data-tmetric="${t.key}" aria-pressed="${i === 0 ? "true" : "false"}">${esc(t.label)}</button>`).join("");
  return `
      <div class="tchart-tabs">${tabs}</div>
      <div id="tchart-box">${trainingChartSvg(firstEntries, first)}</div>
      <p class="note" id="tchart-note">${esc(first.label)}（${esc(first.unit)}）の推移です。日付順に点が増えます。</p>
      <noscript><style>.tchart-tabs{display:none;}</style></noscript>
      <script>
      (function () {
        var DATA = ${JSON.stringify(data)};
        var ITEMS = ${JSON.stringify(present.map((t) => ({ key: t.key, label: t.label, unit: t.unit })))};
        function fv(v) { return String(Math.round(v * 100) / 100); }
        function drawChart(key) {
          var item = ITEMS[0];
          for (var k = 0; k < ITEMS.length; k++) { if (ITEMS[k].key === key) item = ITEMS[k]; }
          var entries = DATA[key] || [];
          var W = 320, H = 140, left = 44, right = 308, top = 24, bottom = 106;
          var n = entries.length;
          var xs = [];
          for (var i = 0; i < n; i++) xs.push(n === 1 ? (left + right) / 2 : left + (right - left) * (i / (n - 1)));
          var pts = [];
          entries.forEach(function (e, i) {
            if (e.v !== null && e.v !== undefined && isFinite(e.v)) pts.push({ i: i, d: e.d, v: Number(e.v) });
          });
          if (!pts.length) return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;" role="img"><text x="160" y="72" text-anchor="middle" font-size="12" fill="#2B2622">データがありません</text></svg>';
          var vals = pts.map(function (p) { return p.v; });
          var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
          var range = max - min;
          var pad = range > 0 ? range * 0.18 : Math.max(0.5, Math.abs(max) * 0.05);
          var aMin = min - pad, aMax = max + pad;
          function Y(v) { return top + (bottom - top) * (1 - (v - aMin) / (aMax - aMin)); }
          var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;" role="img">';
          [aMax, (aMin + aMax) / 2, aMin].forEach(function (gv) {
            var y = Math.round(Y(gv));
            s += '<line x1="' + left + '" y1="' + y + '" x2="' + right + '" y2="' + y + '" stroke="#E3E3EC"/><text x="' + (left - 6) + '" y="' + (y + 3) + '" text-anchor="end" font-size="9" fill="#2B2622">' + fv(gv) + '</text>';
          });
          s += '<line x1="' + left + '" y1="' + (top - 6) + '" x2="' + left + '" y2="' + bottom + '" stroke="#DDD"/><line x1="' + left + '" y1="' + bottom + '" x2="' + right + '" y2="' + bottom + '" stroke="#DDD"/>';
          if (pts.length >= 2) {
            s += '<polyline points="' + pts.map(function (p) { return Math.round(xs[p.i]) + ',' + Math.round(Y(p.v)); }).join(' ') + '" fill="none" stroke="#F2A65A" stroke-width="3"/>';
          }
          pts.forEach(function (p) {
            s += '<circle cx="' + Math.round(xs[p.i]) + '" cy="' + Math.round(Y(p.v)) + '" r="4" fill="#F2A65A" stroke="#fff" stroke-width="1.5"/>';
          });
          pts.forEach(function (p) {
            s += '<text x="' + Math.round(xs[p.i]) + '" y="' + Math.round(Y(p.v) - 9) + '" text-anchor="middle" font-size="10" font-weight="700" fill="#2B2622">' + fv(p.v) + '</text>';
            s += '<text x="' + Math.round(xs[p.i]) + '" y="124" text-anchor="middle" font-size="10" fill="#2B2622">' + p.d + '</text>';
          });
          s += '</svg>';
          return s;
        }
        var box = document.getElementById('tchart-box');
        var note = document.getElementById('tchart-note');
        var tabs = document.querySelectorAll('.tchart-tab');
        function select(key, btn) {
          var item = ITEMS[0];
          for (var k = 0; k < ITEMS.length; k++) { if (ITEMS[k].key === key) item = ITEMS[k]; }
          if (box) box.innerHTML = drawChart(key);
          if (note) note.textContent = item.label + '（' + item.unit + '）の推移です。日付順に点が増えます。';
          for (var i = 0; i < tabs.length; i++) {
            var on = tabs[i] === btn;
            if (on) { tabs[i].classList.add('active'); } else { tabs[i].classList.remove('active'); }
            tabs[i].setAttribute('aria-pressed', on ? 'true' : 'false');
          }
        }
        for (var j = 0; j < tabs.length; j++) {
          (function (tab) {
            tab.addEventListener('click', function () { select(tab.getAttribute('data-tmetric'), tab); });
          })(tabs[j]);
        }
      })();
      </script>`;
}

/* 個人ページの履歴系リストの「もっと見る」折りたたみ（2026-11-09 ユーザー指示）。
   記録が増えると個人ページが長くなりすぎるため、初期表示は直近3件（数値表は最新3列）に絞り、
   残りは「もっと見る（残りN件）」ボタンで展開、「閉じる」で畳めるようにする。
   （当初は5件だったが、機能追加でページが長くなったため 2026-11-17 にユーザー決定で3件へ変更）
   実装はプログレッシブ・エンハンスメント：サーバーは全件をそのまま描画し、折りたたみと
   ボタンの生成はこのスクリプトだけが行う。JavaScript が無効な環境では全件が見えるままになる。
   対象は data-more（リスト系：data-side="first" は先頭から、"last" は末尾から3件を残す）と
   data-more-cols（数値表：最新3列を残し、古い列を隠す）を付けた要素。
   グラフ（身体・トレーニング）は傾向を見るものなので対象にせず、常時全期間を表示する。 */
function moreFoldScript() {
  return `
      <script>
      (function () {
        function setHidden(el, hide) {
          if (hide) { el.classList.add('more-hidden'); } else { el.classList.remove('more-hidden'); }
        }
        function makeToggle(count, onToggle) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'more-btn';
          var closedLabel = 'もっと見る（残り' + count + '件）';
          var open = false;
          btn.textContent = closedLabel;
          btn.setAttribute('aria-expanded', 'false');
          btn.addEventListener('click', function () {
            open = !open;
            onToggle(open);
            btn.textContent = open ? '閉じる' : closedLabel;
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
          });
          return btn;
        }
        function foldTargets(targets, count, insertAfter) {
          var btn = makeToggle(count, function (open) {
            for (var m = 0; m < targets.length; m++) setHidden(targets[m], !open);
          });
          for (var n = 0; n < targets.length; n++) setHidden(targets[n], true);
          insertAfter.parentNode.insertBefore(btn, insertAfter.nextSibling);
        }
        var lists = document.querySelectorAll('[data-more]');
        for (var i = 0; i < lists.length; i++) {
          (function (box) {
            var keep = parseInt(box.getAttribute('data-more'), 10) || 3;
            var side = box.getAttribute('data-side') || 'first';
            var items = box.querySelectorAll('[data-mitem]');
            if (items.length <= keep) return;
            var hidden = [];
            if (side === 'last') {
              for (var j = 0; j < items.length - keep; j++) hidden.push(items[j]);
            } else {
              for (var k = keep; k < items.length; k++) hidden.push(items[k]);
            }
            foldTargets(hidden, hidden.length, box);
          })(lists[i]);
        }
        var colTables = document.querySelectorAll('[data-more-cols]');
        for (var t = 0; t < colTables.length; t++) {
          (function (table) {
            var keep = parseInt(table.getAttribute('data-more-cols'), 10) || 3;
            var rows = table.rows;
            if (!rows || !rows.length) return;
            var roundCols = rows[0].cells.length - 1;
            if (roundCols <= keep) return;
            var hideCount = roundCols - keep;
            var cells = [];
            for (var r = 0; r < rows.length; r++) {
              for (var c = 1; c <= hideCount; c++) {
                if (rows[r].cells[c]) cells.push(rows[r].cells[c]);
              }
            }
            foldTargets(cells, hideCount, table);
          })(colTables[t]);
        }
      })();
      </script>`;
}

/* 個人ページ内のトレーニング記録セクション。
   editable=true（選手本人）のときだけ、追加ボタン・編集リンク・削除ボタンを出す。
   指導者ビュー・管理者ビューでは閲覧のみ */
/* ================= コンディショニング記録（日々の独立記録） =================
   睡眠時間・疲労感・体の痛みを、測定回とは切り離して日々残す記録（2026-11-17 ユーザー決定で
   測定記録から分離し、トレーニング記録と同じ「日々の記録」に一本化）。
   選手本人が日付つきで何件でも追加でき、自分の記録は編集・削除できる。
   睡眠・疲労感・体の痛みはどれか1つ以上が必須（全部空の登録は不可）。
   疲労感・体の痛みは1〜10で、数字が大きいほど強い向き（従来から統一。
   2026-11-23 に5段階から10段階へ変更し、既存データは2倍換算で移行） */
async function memberConditioningLogs(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM conditioning_logs WHERE member_id = ? ORDER BY log_date ASC, id ASC").bind(memberId).all();
  return res.results || [];
}

async function getConditioningLog(env, memberId, logId) {
  return env.DB.prepare("SELECT * FROM conditioning_logs WHERE id = ? AND member_id = ?").bind(logId, memberId).first();
}

/* コンディショニング入力の検証：日付（必須・実在）／睡眠時間（任意・0〜24）／
   疲労感・体の痛み（任意・1〜10の整数）。3項目とも空なら登録不可。
   痛い部位・メモ（pain_note）は任意の自由記入（100文字まで）で、必須判定には含めない */
function parseConditioningForm(f) {
  const date = String(f.log_date || "").trim();
  if (!validLogDate(date)) return { error: "日付を正しく入力してください。" };
  const sleep = num(f.sleep_hours);
  if (sleep !== null && (sleep < 0 || sleep > 24)) {
    return { error: "睡眠時間は0〜24時間の範囲で入力してください。" };
  }
  const parseScale = (raw, label) => {
    const v = num(raw);
    if (v === null) return { value: null };
    if (!Number.isInteger(v) || v < 1 || v > 10) {
      return { error: `${label}は1〜10で選んでください。` };
    }
    return { value: v };
  };
  const fatigueParsed = parseScale(f.fatigue, "疲労感");
  if (fatigueParsed.error) return { error: fatigueParsed.error };
  const painParsed = parseScale(f.pain, "体の痛み");
  if (painParsed.error) return { error: painParsed.error };
  const fatigue = fatigueParsed.value;
  const pain = painParsed.value;
  if (sleep === null && fatigue === null && pain === null) {
    return { error: "睡眠時間・疲労感・体の痛みのうち、1つは入力してください。" };
  }
  const painNote = String(f.pain_note || "").trim();
  if (painNote.length > 100) {
    return { error: "痛い部位・メモは100文字以内で入力してください。" };
  }
  return { date, sleep, fatigue, pain, painNote };
}

function conditioningSection(team, member, logs, editable) {
  const base = `/t/${esc(team.slug)}/member/${member.id}`;
  let inner = "";
  if (!logs.length) {
    inner = `<p style="font-size:14px;">まだコンディショニング記録がありません。${editable ? "睡眠時間・疲労感・体の痛みを、日付つきで日々残せます。" : ""}</p>`;
  } else {
    const desc = [...logs].sort((a, b) => (a.log_date < b.log_date ? 1 : a.log_date > b.log_date ? -1 : Number(b.id) - Number(a.id)));
    const latestLog = desc[0];
    /* 直近10件の平均（睡眠・疲労感・体の痛みそれぞれ、記録がある分だけで平均する。
       当初は7件だったが 2026-11-17 にユーザー指示で10件へ変更） */
    const recent = desc.slice(0, 10);
    const avgOf = (rows, key) => {
      const vals = rows.map((r) => num(r[key])).filter((v) => v !== null);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const avgSleep = avgOf(recent, "sleep_hours");
    const avgFatigue = avgOf(recent, "fatigue");
    const avgPain = avgOf(recent, "pain");
    const scaleText = (l, key) => num(l[key]) !== null
      ? `${fmtFatigue(l[key])}<small> ／10</small>`
      : "—";
    const scaleLabel = (l, key, labels) => num(l[key]) !== null ? esc(labels[Math.round(num(l[key]))] || "") : "—";
    const fatigueLabel = (l) => scaleLabel(l, "fatigue", FATIGUE_LABELS);
    const painLabel = (l) => scaleLabel(l, "pain", PAIN_LABELS);
    const rows = desc.map((l) => {
      const ops = editable ? `<td style="white-space:nowrap;"><a href="${base}/conditioning/${l.id}/edit">編集</a></td><td style="white-space:nowrap;"><form method="POST" action="${base}/conditioning/${l.id}/delete" onsubmit="return confirm('この記録を削除しますか？');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除</button></form></td>` : "";
      /* 痛い部位・メモは、体の痛みのセル内に小さく添える（一覧の列は増やさない。
         痛みの数値が無くても、部位だけ書いてある記録は部位を表示する） */
      const painParts = [];
      if (num(l.pain) !== null) painParts.push(`${fmtFatigue(l.pain)}（${painLabel(l)}）`);
      const noteText = String(l.pain_note || "").trim();
      if (noteText) painParts.push(`<span style="font-size:12.5px;">部位：${esc(noteText)}</span>`);
      const painCell = painParts.length ? painParts.join("<br>") : "—";
      return `<tr data-mitem><td>${fmtLogDate(l.log_date)}</td><td>${fmt1(l.sleep_hours)}${num(l.sleep_hours) !== null ? " 時間" : ""}</td><td>${num(l.fatigue) !== null ? `${fmtFatigue(l.fatigue)}（${fatigueLabel(l)}）` : "—"}</td><td>${painCell}</td>${ops}</tr>`;
    }).join("");
    const latestPainNote = String(latestLog.pain_note || "").trim();
    inner = `
      <label style="margin-top:0;">最新の記録（${fmtLogDate(latestLog.log_date)}）</label>
      <div class="grid3">
        <div><div class="num">${fmt1(latestLog.sleep_hours)}${num(latestLog.sleep_hours) !== null ? "<small> 時間</small>" : ""}</div>睡眠時間</div>
        <div><div class="num">${scaleText(latestLog, "fatigue")}</div>疲労感<div class="delta">${fatigueLabel(latestLog)}</div></div>
        <div><div class="num">${scaleText(latestLog, "pain")}</div>体の痛み<div class="delta">${painLabel(latestLog)}${latestPainNote ? `<br>部位：${esc(latestPainNote)}` : ""}</div></div>
      </div>
      <label>直近${recent.length}件の平均</label>
      <div class="grid3">
        <div><div class="num">${avgSleep !== null ? avgSleep.toFixed(1) : "—"}${avgSleep !== null ? "<small> 時間</small>" : ""}</div>睡眠時間の平均</div>
        <div><div class="num">${avgFatigue !== null ? avgFatigue.toFixed(1) : "—"}${avgFatigue !== null ? "<small> ／10</small>" : ""}</div>疲労感の平均</div>
        <div><div class="num">${avgPain !== null ? avgPain.toFixed(1) : "—"}${avgPain !== null ? "<small> ／10</small>" : ""}</div>体の痛みの平均</div>
      </div>
      <table style="margin-top:14px;" data-more="3" data-side="first">
        <tr><th>日付</th><th>睡眠時間</th><th>疲労感</th><th>体の痛み</th>${editable ? "<th></th><th></th>" : ""}</tr>
        ${rows}
      </table>
      ${infoDetails("記録の見方", `<p style="font-size:13.5px;margin-top:8px;">疲労感・体の痛みは1〜10で、数字が大きいほど強いです。平均は、直近の記録（最大10件）のうち、入力がある分だけで計算しています。これまでの記録は全${logs.length}件です。</p>`)}`;
  }
  const manage = editable ? `
      <div style="margin-top:14px;">
        <a class="btn orange" href="${base}/conditioning/new">コンディショニングを記録する</a>
      </div>
      <p class="note">測定の日でなくても、いつでも書き足せます（どれか1つだけの記録でも大丈夫です）。</p>` : "";
  /* 見出し＋カードの包みは呼び出し側（personalPage）の折りたたみセクションが担うため、
     ここではセクションの中身だけを返す（2026-11-23 見本v3の本番反映） */
  return `${inner}${manage}`;
}

function conditioningFormPage(team, member, log, error = "", vals = null) {
  const isEdit = !!log;
  const v = vals || (isEdit
    ? { log_date: log.log_date, sleep_hours: log.sleep_hours === null || log.sleep_hours === undefined ? "" : String(log.sleep_hours), fatigue: log.fatigue === null || log.fatigue === undefined ? "" : String(log.fatigue), pain: log.pain === null || log.pain === undefined ? "" : String(log.pain), pain_note: String(log.pain_note || "") }
    : { log_date: todayJst(), sleep_hours: "", fatigue: "", pain: "", pain_note: "" });
  const action = isEdit
    ? `/t/${esc(team.slug)}/member/${member.id}/conditioning/${log.id}/edit`
    : `/t/${esc(team.slug)}/member/${member.id}/conditioning/new`;
  const body = `
  <h2>コンディショニングを${isEdit ? "編集" : "記録"}</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      <label>日付</label>
      <input name="log_date" type="date" required value="${esc(v.log_date)}">
      <label>睡眠時間（時間）</label>
      <div class="row">
        <div><input name="sleep_hours" type="number" step="0.1" min="0" max="24" placeholder="例：7.5" value="${esc(v.sleep_hours)}"></div>
      </div>
      <p class="note" style="margin:4px 0 0;">前の晩の睡眠時間を入れてください。</p>
      <label>疲労感</label>
      <p class="note" style="margin:2px 0 6px;">いまの疲れ具合を教えてください。</p>
      <div class="scale-opts">
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((fv) => `<span class="scale-item"><label class="scale-opt"><input type="radio" name="fatigue" value="${fv}" ${String(v.fatigue) === String(fv) ? "checked" : ""}>${fv}</label>${FATIGUE_HINTS[fv] ? `<span class="scale-word">${FATIGUE_HINTS[fv]}</span>` : ""}</span>`).join("")}
      </div>
      <label>体の痛み</label>
      <p class="note" style="margin:2px 0 6px;">体の痛みがある場合は教えてください。</p>
      <div class="scale-opts">
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((pv) => `<span class="scale-item"><label class="scale-opt"><input type="radio" name="pain" value="${pv}" ${String(v.pain) === String(pv) ? "checked" : ""}>${pv}</label>${PAIN_HINTS[pv] ? `<span class="scale-word">${PAIN_HINTS[pv]}</span>` : ""}</span>`).join("")}
      </div>
      <label>痛い部位・メモ（任意）</label>
      <input name="pain_note" type="text" maxlength="100" placeholder="例：右膝、腰" value="${esc(v.pain_note ?? "")}">
      <p class="note" style="margin:4px 0 0;">痛いところがある場合は、部位を書いてください（100文字まで）。</p>
      <p class="note" style="margin-top:10px;">睡眠時間・疲労感・体の痛みは、どれか1つだけでも記録できます（全部空では登録できません）。</p>
      <button class="btn" type="submit">${isEdit ? "この内容で保存する" : "この内容で登録する"}</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: `コンディショニングを${isEdit ? "編集" : "記録"}`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* ================= 食事記録（2026-12-01 追加） =================
   写真＋テキストだけの記録。AI分析・成分計算はしない。
   一覧は週単位（月曜始まり）で切り替えて表示する */

const MEAL_TYPES = [
  { key: "breakfast", label: "朝食" },
  { key: "lunch", label: "昼食" },
  { key: "dinner", label: "夕食" },
  { key: "snack", label: "補食" },
];

function mealTypeLabel(key) {
  const t = MEAL_TYPES.find((x) => x.key === key);
  return t ? t.label : "食事";
}

function mealTypeOrder(key) {
  const i = MEAL_TYPES.findIndex((x) => x.key === key);
  return i < 0 ? 99 : i;
}

async function memberMealLogs(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM meal_logs WHERE member_id = ? ORDER BY log_date ASC, id ASC").bind(memberId).all();
  return res.results || [];
}

async function getMealLog(env, memberId, logId) {
  return env.DB.prepare("SELECT * FROM meal_logs WHERE id = ? AND member_id = ?").bind(logId, memberId).first();
}

/* その選手の「1日の合計摂取カロリー」の対応表（log_date → kcal）。
   選手が日ごとに入力した値（meal_calories）を、個人ページの週表示と
   指導者画面の摂取カロリー一覧で日ごとに引くために使う */
async function memberMealCalorieMap(env, memberId) {
  const res = await env.DB.prepare("SELECT log_date, calories FROM meal_calories WHERE member_id = ? ORDER BY log_date ASC").bind(memberId).all();
  const map = new Map();
  for (const r of res.results || []) map.set(String(r.log_date), Number(r.calories));
  return map;
}

/* 1日の合計摂取カロリーの入力検証：日付（必須・実在）／カロリー（0〜20000kcal の整数）。
   カロリー欄が空欄のときは、その日の値を消す（clear）扱いにする */
function parseMealCalorieForm(f) {
  const date = String(f.log_date || "").trim();
  if (!validLogDate(date)) return { error: "日付を正しく入力してください。" };
  const raw = String(f.calories ?? "").trim();
  if (raw === "") return { date, clear: true };
  if (!/^\d+$/.test(raw)) return { error: "カロリーは0〜20000の整数で入力してください。" };
  const calories = Number(raw);
  if (!Number.isInteger(calories) || calories < 0 || calories > 20000) {
    return { error: "カロリーは0〜20000の整数で入力してください。" };
  }
  return { date, calories };
}

/* 1日の合計摂取カロリーの表示（kcal の桁区切りつき）。未入力の日は null を返し、
   呼び出し側で「未入力」と分かる表示にする */
function fmtMealCalorie(calMap, dateStr) {
  if (!calMap || !calMap.has(dateStr)) return null;
  return `${Number(calMap.get(dateStr)).toLocaleString("ja-JP")} kcal`;
}

/* その選手の写真の状態対応表（meal_log_id → { id, active, purged }）。一覧表示用に
   バイナリ本体は読まず、保存先の有無（R2キー／D1 BLOB）と削除済みの印だけを引く。
   active＝いま見られる写真がある／purged＝保存期間を過ぎて自動削除された */
async function mealPhotoStateMap(env, memberId) {
  const res = await env.DB.prepare(
    "SELECT id, meal_log_id, purged_at, CASE WHEN r2_key IS NOT NULL AND r2_key <> '' THEN 1 ELSE 0 END AS has_r2, CASE WHEN data IS NOT NULL THEN 1 ELSE 0 END AS has_data FROM meal_photos WHERE member_id = ? ORDER BY id ASC"
  ).bind(memberId).all();
  const map = new Map();
  for (const r of res.results || []) {
    map.set(Number(r.meal_log_id), {
      id: Number(r.id),
      active: !r.purged_at && (Number(r.has_r2) === 1 || Number(r.has_data) === 1),
      purged: !!r.purged_at,
    });
  }
  return map;
}

async function getMealPhoto(env, memberId, photoId) {
  return env.DB.prepare("SELECT * FROM meal_photos WHERE id = ? AND member_id = ?").bind(photoId, memberId).first();
}

/* 食事写真の保存（2026-12-03 R2移行）。R2 バインディング（env.PHOTOS）がある環境では
   圧縮済みバイナリを R2 に保存し、D1 にはキーだけを持つ。バインディングが無い環境や
   R2 への保存に失敗した場合は、従来どおり D1 の BLOB に保存する（バインディング設定が
   済む前でも食事記録が壊れず、移行前の写真との読み取り互換も保つため）。
   配信は必ず認証付きルート（/meal-photo/:id）経由とし、R2 の公開URLは作らない */
async function storeMealPhoto(env, teamId, memberId, logId, mime, bytes) {
  const r2 = env.PHOTOS;
  if (r2) {
    const key = `meal-photos/${teamId}/${memberId}/${logId}/${crypto.randomUUID()}`;
    try {
      await r2.put(key, bytes, { httpMetadata: { contentType: mime } });
      await env.DB.prepare(
        "INSERT INTO meal_photos (meal_log_id, team_id, member_id, mime, size, data, r2_key, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)"
      ).bind(logId, teamId, memberId, mime, bytes.length, key, nowIso()).run();
      return;
    } catch (e) {
      /* R2 への保存に失敗したら D1 保存に切り替える */
    }
  }
  await env.DB.prepare(
    "INSERT INTO meal_photos (meal_log_id, team_id, member_id, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(logId, teamId, memberId, mime, bytes.length, bytes, nowIso()).run();
}

/* 食事写真を行ごと削除する（差し替え・写真削除・記録削除用）。R2 の実体もあわせて消す */
async function deleteMealPhotosForLog(env, memberId, logId) {
  const res = await env.DB.prepare("SELECT r2_key FROM meal_photos WHERE meal_log_id = ? AND member_id = ?").bind(logId, memberId).all();
  if (env.PHOTOS) {
    for (const r of res.results || []) {
      if (r.r2_key) { try { await env.PHOTOS.delete(String(r.r2_key)); } catch (e) {} }
    }
  }
  await env.DB.prepare("DELETE FROM meal_photos WHERE meal_log_id = ? AND member_id = ?").bind(logId, memberId).run();
}

/* チーム削除時の R2 後片付け（行の削除は呼び出し側の既存処理で行う） */
async function deleteMealPhotoObjectsForTeam(env, teamId) {
  if (!env.PHOTOS) return;
  const res = await env.DB.prepare("SELECT r2_key FROM meal_photos WHERE team_id = ? AND r2_key IS NOT NULL AND r2_key <> ''").bind(teamId).all();
  for (const r of res.results || []) {
    try { await env.PHOTOS.delete(String(r.r2_key)); } catch (e) {}
  }
}

/* ===== プロフィールの顔写真（2026-12-03 本人追加指示） =====
   保存先は食事写真と同じ流儀（R2 バインディングがあれば R2、無ければ D1 の BLOB。
   R2 保存に失敗したら D1 に切り替える）。食事写真との違いは、保存期間による
   自動削除（3か月）の対象にしないこと（purgeOldMealPhotos は meal_photos だけを
   対象にするため、顔写真には一切触れない）。配信は必ず認証付きルート
   （/t/:slug/member/:id/photo）経由とし、R2 の公開URLは作らない */
async function getProfilePhoto(env, memberId) {
  return env.DB.prepare("SELECT * FROM profile_photos WHERE member_id = ?").bind(memberId).first();
}

/* 顔写真の行が「いま見られる実体」を持っているか（R2キーか D1 BLOB のどちらか） */
function profilePhotoHasEntity(row) {
  return !!row && (!!row.data || !!(row.r2_key && String(row.r2_key) !== ""));
}

/* チーム全員分の顔写真の有無（member_id → 写真ID）。指導者一覧のサムネイル用に、
   バイナリ本体は読まず ID だけを引く */
async function profilePhotoMap(env, teamId) {
  const res = await env.DB.prepare(
    "SELECT id, member_id, CASE WHEN data IS NOT NULL THEN 1 ELSE 0 END AS has_data, CASE WHEN r2_key IS NOT NULL AND r2_key <> '' THEN 1 ELSE 0 END AS has_r2 FROM profile_photos WHERE team_id = ?"
  ).bind(teamId).all();
  const map = new Map();
  for (const r of res.results || []) {
    if (Number(r.has_data) === 1 || Number(r.has_r2) === 1) map.set(Number(r.member_id), Number(r.id));
  }
  return map;
}

/* 顔写真の保存（1選手1枚。差し替え時は古い実体から消してから保存する） */
async function storeProfilePhoto(env, teamId, memberId, mime, bytes) {
  await deleteProfilePhoto(env, memberId);
  const r2 = env.PHOTOS;
  if (r2) {
    const key = `profile-photos/${teamId}/${memberId}/${crypto.randomUUID()}`;
    try {
      await r2.put(key, bytes, { httpMetadata: { contentType: mime } });
      await env.DB.prepare(
        "INSERT INTO profile_photos (team_id, member_id, mime, size, data, r2_key, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)"
      ).bind(teamId, memberId, mime, bytes.length, key, nowIso(), nowIso()).run();
      return;
    } catch (e) {
      /* R2 への保存に失敗したら D1 保存に切り替える */
    }
  }
  await env.DB.prepare(
    "INSERT INTO profile_photos (team_id, member_id, mime, size, data, r2_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '', ?, ?)"
  ).bind(teamId, memberId, mime, bytes.length, bytes, nowIso(), nowIso()).run();
}

/* 顔写真の削除（行と R2 の実体をあわせて消す。選手削除・差し替え・写真削除で使う） */
async function deleteProfilePhoto(env, memberId) {
  const row = await getProfilePhoto(env, memberId);
  if (!row) return;
  if (row.r2_key && env.PHOTOS) { try { await env.PHOTOS.delete(String(row.r2_key)); } catch (e) {} }
  await env.DB.prepare("DELETE FROM profile_photos WHERE member_id = ?").bind(memberId).run();
}

/* チーム削除時の顔写真の R2 後片付け（行の削除は呼び出し側で行う） */
async function deleteProfilePhotoObjectsForTeam(env, teamId) {
  if (!env.PHOTOS) return;
  const res = await env.DB.prepare("SELECT r2_key FROM profile_photos WHERE team_id = ? AND r2_key IS NOT NULL AND r2_key <> ''").bind(teamId).all();
  for (const r of res.results || []) {
    try { await env.PHOTOS.delete(String(r.r2_key)); } catch (e) {}
  }
}

/* 顔写真の配信URL（認証付きルート） */
function profilePhotoUrl(team, member) {
  return `/t/${esc(team.slug)}/member/${member.id}/photo`;
}

/* 顔写真の表示ブロック（個人ページのプロフィール部分用）。未登録の選手は
   壊れた画像にせず、名前の頭文字の丸（プレースホルダ）で出す */
function facePhotoBlockHtml(team, member, hasPhoto, size = 72) {
  if (hasPhoto) {
    return `<p style="margin:0 0 8px;"><img src="${profilePhotoUrl(team, member)}" alt="${esc(member.name)} さんの顔写真" style="display:block;width:${size}px;height:${size}px;object-fit:cover;border-radius:50%;background:#ECECF2;"></p>`;
  }
  const initial = esc(String(member.name || "?").slice(0, 1));
  return `<p style="margin:0 0 8px;"><span style="display:inline-flex;align-items:center;justify-content:center;width:${size}px;height:${size}px;border-radius:50%;background:#E7E7F2;color:#767684;font-weight:800;font-size:${Math.round(size / 2.2)}px;">${initial}</span></p>`;
}

/* 指導者一覧用の小さなサムネイル（名前の横に出して選手を判別しやすくする）。
   未登録の選手は頭文字の小さな丸で出す */
function faceThumbHtml(team, member, hasPhoto) {
  if (hasPhoto) {
    return `<img src="${profilePhotoUrl(team, member)}" alt="" loading="lazy" style="width:30px;height:30px;object-fit:cover;border-radius:50%;vertical-align:-9px;margin-right:6px;background:#ECECF2;">`;
  }
  const initial = esc(String(member.name || "?").slice(0, 1));
  return `<span style="display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:50%;background:#E7E7F2;color:#767684;font-weight:800;font-size:13px;vertical-align:-9px;margin-right:6px;">${initial}</span>`;
}

/* 顔写真の入力欄（本人のプロフィール設定・指導者の選手情報編集で共用）。
   photoId は現在の写真の ID（未登録は null） */
function facePhotoFieldHtml(team, member, photoId) {
  return `
      <label>顔写真（任意）</label>
      ${photoId ? `<p style="margin:4px 0;"><img src="${profilePhotoUrl(team, member)}" alt="現在の顔写真" style="display:block;width:96px;height:96px;object-fit:cover;border-radius:50%;background:#ECECF2;"></p>
      <label style="font-weight:400;font-size:14px;"><input type="checkbox" name="remove_photo" value="1" style="width:auto;"> 顔写真を削除する（新しい写真を選ぶと差し替わります）</label>` : `<p class="note" style="margin:4px 0;">顔写真はまだ登録されていません。</p>`}
      <input id="face-photo-input" name="photo" type="file" accept="image/*">
      <p class="note" style="margin:4px 0 0;">写真は自動で小さくしてから送ります（長辺1200pxまで）。顔写真は自動削除の対象にはなりません。見られるのは、本人と、自分のチームの指導者と運営だけです。</p>`;
}

/* アップロード写真のブラウザ側圧縮スクリプト（食事写真と同じ仕組み。
   対象の file input の id を渡して使う） */
function photoCompressScriptHtml(inputId) {
  return `
  <script>
  (function () {
    var input = document.getElementById('${inputId}');
    if (!input) return;
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file || !/^image\\//.test(file.type)) return;
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var max = 1200;
          var w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h) { URL.revokeObjectURL(url); return; }
          var scale = Math.min(1, max / Math.max(w, h));
          if (scale === 1 && file.type === 'image/jpeg' && file.size < 400000) { URL.revokeObjectURL(url); return; }
          var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
          var canvas = document.createElement('canvas');
          canvas.width = cw; canvas.height = ch;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          canvas.toBlob(function (blob) {
            URL.revokeObjectURL(url);
            if (!blob || blob.size >= file.size) return;
            try {
              var dt = new DataTransfer();
              dt.items.add(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
              input.files = dt.files;
            } catch (e) {}
          }, 'image/jpeg', 0.82);
        } catch (e) { URL.revokeObjectURL(url); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); };
      img.src = url;
    });
  })();
  </script>`;
}

/* 写真の保存期限の境目（JST の今日から3か月前の日付）。記録日がこの日より前の写真が
   自動削除の対象になる（ちょうど3か月前の日の写真はまだ残す） */
function mealPhotoCutoffDate() {
  const parts = todayJst().split("-").map(Number);
  const first = new Date(Date.UTC(parts[0], parts[1] - 1 - 3, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(parts[2], lastDay);
  const p = (x) => String(x).padStart(2, "0");
  return `${first.getUTCFullYear()}-${p(first.getUTCMonth() + 1)}-${p(day)}`;
}

/* 食事写真の自動削除（2026-12-03 本人確定：記録日から3か月を過ぎた写真は消していく）。
   消すのは写真の実体（R2オブジェクト／D1 BLOB）と参照だけで、食事記録そのもの
   （日付・区分・メモ）は残す。削除した行には purged_at を入れ、一覧で
   「保存期間を過ぎて削除された」と分かるようにする。
   実行タイミング：その選手の個人ページ表示時と、食事記録の追加時（どちらも
   その選手の分だけを掃除する）。呼び出し側では失敗しても本処理を止めないよう
   try/catch で包む前提の補助処理 */
async function purgeOldMealPhotos(env, memberId) {
  const cutoff = mealPhotoCutoffDate();
  const res = await env.DB.prepare(
    `SELECT p.id AS id, p.r2_key AS r2_key FROM meal_photos p
     JOIN meal_logs l ON l.id = p.meal_log_id
     WHERE p.member_id = ? AND l.log_date < ? AND p.purged_at IS NULL
       AND (p.data IS NOT NULL OR (p.r2_key IS NOT NULL AND p.r2_key <> ''))`
  ).bind(memberId, cutoff).all();
  const rows = res.results || [];
  for (const r of rows) {
    if (r.r2_key && env.PHOTOS) { try { await env.PHOTOS.delete(String(r.r2_key)); } catch (e) {} }
    await env.DB.prepare("UPDATE meal_photos SET data = NULL, r2_key = '', purged_at = ? WHERE id = ?").bind(nowIso(), r.id).run();
  }
  return rows.length;
}

/* 週（月曜始まり）の計算。日付文字列（YYYY-MM-DD、JST の暦日）同士で扱い、
   内部の曜日計算だけ UTC の Date で行う */
const WEEKDAY_JA = ["日", "月", "火", "水", "木", "金", "土"];

function addDaysStr(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function weekStartOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const dow = d.getUTCDay(); /* 0=日曜 */
  const back = (dow + 6) % 7; /* 月曜までの戻り日数 */
  return addDaysStr(dateStr, -back);
}

function fmtDayHead(dateStr) {
  const parts = String(dateStr || "").split("-");
  if (parts.length !== 3) return esc(dateStr || "");
  const d = new Date(`${dateStr}T00:00:00Z`);
  return `${Number(parts[1])}/${Number(parts[2])}（${WEEKDAY_JA[d.getUTCDay()]}）`;
}

function fmtWeekRange(startStr) {
  return `${fmtDayHead(startStr)} 〜 ${fmtDayHead(addDaysStr(startStr, 6))}`;
}

/* 食事記録セクション（個人ページの折りたたみの中身）。
   週の切り替えは個人ページのクエリ ?mw=YYYY-MM-DD（その週の任意の日）で受け、
   前の週・次の週へのリンクで移動する。写真は認証付きルートのサムネイルで出し、
   タップすると写真単体の表示（大きい表示）へ進む */
function mealSection(team, member, logs, photoMap, editable, weekParam, calMap) {
  const base = `/t/${esc(team.slug)}/member/${member.id}`;
  const cal = calMap || new Map();
  const thisWeek = weekStartOf(todayJst());
  const start = weekParam && validLogDate(weekParam) ? weekStartOf(weekParam) : thisWeek;
  const end = addDaysStr(start, 6);
  const inWeek = logs.filter((l) => l.log_date >= start && l.log_date <= end);
  /* 合計摂取カロリーだけ入力した日（食事記録が無い日）も、その週の日として出す */
  const calDatesInWeek = [...cal.keys()].filter((d) => d >= start && d <= end);
  const prevWeek = addDaysStr(start, -7);
  const nextWeek = addDaysStr(start, 7);
  let inner = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <a href="${base}?mw=${prevWeek}#sec-meals" style="font-size:14px;">← 前の週</a>
        <span style="font-weight:800;font-size:15px;">${fmtWeekRange(start)}</span>
        ${start < thisWeek ? `<a href="${base}?mw=${nextWeek}#sec-meals" style="font-size:14px;">次の週 →</a>` : `<span style="font-size:14px;color:var(--muted,#767684);">今週</span>`}
      </div>
      ${start !== thisWeek ? `<p style="margin-top:6px;font-size:13.5px;"><a href="${base}#sec-meals">今週の記録に戻る</a></p>` : ""}
      <p class="note" style="margin-top:8px;">写真は直近3か月分まで見られます（記録日から3か月を過ぎた写真は、自動で削除されます）。</p>`;
  /* 1日の合計摂取カロリーの入力欄（本人のときだけ。欄は1つだけ：朝・昼・夕・補食を
     ひっくるめたその日の合計を、選手が自分で計算して日ごとに入力する形。
     すでに値がある日に同じ日付で保存すると上書きされ、カロリー欄を空欄で保存すると
     その日の値が消える） */
  if (editable) {
    inner += `
      <form method="POST" action="${base}/meal-calorie" style="margin-top:12px;padding:10px 12px;border:1px solid #E3E3EC;border-radius:10px;background:#F8F8FB;">
        <div style="font-weight:800;font-size:14.5px;">1日の合計摂取カロリーを入力する</div>
        <p class="note" style="margin-top:4px;">朝食・昼食・夕食・補食を合わせた、その日1日分の合計を入力してください。</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:8px;">
          <label style="margin:0;font-size:13px;">日付<input name="log_date" type="date" required value="${todayJst()}" style="display:block;margin-top:4px;"></label>
          <label style="margin:0;font-size:13px;">合計（kcal）<input name="calories" type="number" inputmode="numeric" min="0" max="20000" step="1" placeholder="例：3200" style="display:block;margin-top:4px;width:130px;"></label>
          <button class="btn" type="submit" style="margin:0;">保存する</button>
        </div>
        ${infoDetails("入力の注意", `<p style="font-size:13.5px;margin-top:8px;">入れた値は、その日の見出しの下に表示されます。すでに値がある日に保存すると上書きされます。カロリー欄を空欄で保存すると、その日の値は消えます。</p>`)}
      </form>`;
  }
  if (!inWeek.length && !calDatesInWeek.length) {
    inner += `<p style="font-size:14px;margin-top:12px;">この週の食事記録はまだありません。${editable ? "食べたものを写真とメモで残せます。" : ""}</p>`;
  } else {
    const byDate = new Map();
    for (const l of inWeek) {
      if (!byDate.has(l.log_date)) byDate.set(l.log_date, []);
      byDate.get(l.log_date).push(l);
    }
    for (const d of calDatesInWeek) {
      if (!byDate.has(d)) byDate.set(d, []);
    }
    const dates = [...byDate.keys()].sort().reverse();
    inner += dates.map((d) => {
      const dayLogs = [...byDate.get(d)].sort((a, b) => mealTypeOrder(a.meal_type) - mealTypeOrder(b.meal_type) || Number(a.id) - Number(b.id));
      const entries = dayLogs.map((l) => {
        const photoState = photoMap.get(Number(l.id));
        const thumb = photoState && photoState.active
          ? `<a href="${base}/meal-photo/${photoState.id}"><img src="${base}/meal-photo/${photoState.id}" alt="${esc(mealTypeLabel(l.meal_type))}の写真" loading="lazy" style="display:block;width:96px;height:96px;object-fit:cover;border-radius:10px;background:#ECECF2;"></a>`
          : photoState && photoState.purged
            ? `<div style="display:flex;align-items:center;justify-content:center;width:96px;height:96px;flex:none;box-sizing:border-box;padding:6px;border-radius:10px;background:#F1F1F8;border:1px dashed var(--navy-border);color:#767684;font-size:11px;line-height:1.5;text-align:center;">写真は保存期間を過ぎたため削除されました</div>`
            : "";
        const memo = String(l.memo || "").trim()
          ? `<p style="font-size:14px;white-space:pre-wrap;margin-top:2px;">${esc(l.memo)}</p>`
          : "";
        const ops = editable ? `<p style="font-size:13px;margin-top:4px;"><a href="${base}/meal/${l.id}/edit">編集</a>　<form method="POST" action="${base}/meal/${l.id}/delete" onsubmit="return confirm('この食事記録を削除しますか？');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除</button></form></p>` : "";
        return `<div style="display:flex;gap:12px;padding:10px 0;border-top:1px solid #E3E3EC;">
          ${thumb}
          <div style="flex:1;min-width:0;">
            <span style="display:inline-block;background:var(--orange-light,#E7E7F2);border:1px solid var(--navy);border-radius:999px;padding:1px 10px;font-size:13px;font-weight:800;">${esc(mealTypeLabel(l.meal_type))}</span>
            ${memo}
            ${ops}
          </div>
        </div>`;
      }).join("");
      const calText = fmtMealCalorie(cal, d);
      return `<div style="margin-top:12px;">
        <div style="font-weight:800;font-size:15px;">${fmtDayHead(d)}</div>
        <div style="font-size:13.5px;margin-top:2px;">1日の合計摂取カロリー：${calText ? `<b>${calText}</b>` : `<span style="color:var(--muted,#767684);">未入力</span>`}</div>
        ${entries}
      </div>`;
    }).join("");
  }
  const manage = editable ? `
      <div style="margin-top:14px;">
        <a class="btn orange" href="${base}/meal/new">食事を記録する</a>
      </div>
      <p class="note">写真とメモだけで、朝食・昼食・夕食・補食に分けて残せます。</p>` : "";
  return `${inner}${manage}`;
}

/* 食事記録の入力検証：日付（必須・実在）／区分（必須・4種のいずれか）／
   メモ（任意・1000文字まで）。写真は任意で、ルート側で検証する */
function parseMealForm(fd) {
  const date = String(fd.get("log_date") || "").trim();
  if (!validLogDate(date)) return { error: "日付を正しく入力してください。" };
  const mealType = String(fd.get("meal_type") || "");
  if (!MEAL_TYPES.some((t) => t.key === mealType)) return { error: "区分（朝食・昼食・夕食・補食）を選んでください。" };
  const memo = String(fd.get("memo") || "").trim();
  if (memo.length > 1000) return { error: "メモは1000文字以内で入力してください。" };
  return { date, mealType, memo };
}

/* アップロード写真の検証：対応形式（JPEG／PNG／WebP）と上限サイズ。
   ブラウザ側で長辺1200px・JPEG化して送る前提だが、圧縮が効かなかった場合の
   原本が来ても D1 に入る範囲（概ね1MB未満）に収めるための上限 */
const MEAL_PHOTO_MAX_BYTES = 950000;
const MEAL_PHOTO_MIMES = ["image/jpeg", "image/png", "image/webp"];

function mealPhotoFileError(file) {
  if (!MEAL_PHOTO_MIMES.includes(String(file.type || ""))) {
    return "写真は JPEG・PNG・WebP のいずれかで選んでください。";
  }
  if (file.size > MEAL_PHOTO_MAX_BYTES) {
    return "写真のサイズが大きすぎます。別の写真でお試しください。";
  }
  return "";
}

function mealFormPage(team, member, log, photoState, error = "", vals = null) {
  const isEdit = !!log;
  const v = vals || (isEdit
    ? { log_date: log.log_date, meal_type: log.meal_type, memo: String(log.memo || "") }
    : { log_date: todayJst(), meal_type: "lunch", memo: "" });
  const base = `/t/${esc(team.slug)}/member/${member.id}`;
  const action = isEdit ? `${base}/meal/${log.id}/edit` : `${base}/meal/new`;
  const body = `
  <h2>食事を${isEdit ? "編集" : "記録"}</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}" enctype="multipart/form-data">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      <label>日付</label>
      <input name="log_date" type="date" required value="${esc(v.log_date)}">
      <label>区分</label>
      <div class="scale-opts">
      ${MEAL_TYPES.map((t) => `<span class="scale-item"><label class="scale-opt"><input type="radio" name="meal_type" value="${t.key}" ${String(v.meal_type) === t.key ? "checked" : ""}>${t.label}</label></span>`).join("")}
      </div>
      <label>写真（任意）</label>
      ${isEdit && photoState && photoState.active ? `<p style="margin:4px 0;"><img src="${base}/meal-photo/${photoState.id}" alt="現在の写真" style="display:block;width:140px;height:140px;object-fit:cover;border-radius:10px;background:#ECECF2;"></p>
      <label style="font-weight:400;font-size:14px;"><input type="checkbox" name="remove_photo" value="1" style="width:auto;"> 写真を削除する（新しい写真を選ぶと差し替わります）</label>` : ""}
      ${isEdit && photoState && photoState.purged ? `<p class="note" style="margin:4px 0;">写真は保存期間（3か月）を過ぎたため削除されています。新しい写真を選ぶと、その写真で登録されます。</p>` : ""}
      <input id="meal-photo-input" name="photo" type="file" accept="image/*">
      <p class="note" style="margin:4px 0 0;">写真は自動で小さくしてから送ります（長辺1200pxまで）。写真は直近3か月分まで見られます（3か月を過ぎた写真は自動で削除されます）。</p>
      <label>メモ（任意）</label>
      <textarea name="memo" rows="3" maxlength="1000" placeholder="例：ごはん大盛り、鶏むね肉のサラダ、牛乳">${esc(v.memo)}</textarea>
      <button class="btn" type="submit">${isEdit ? "この内容で保存する" : "この内容で登録する"}</button>
    </form>
  </div>
  <p><a href="${base}">← 個人ページに戻る</a></p>
  <script>
  (function () {
    var input = document.getElementById('meal-photo-input');
    if (!input) return;
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file || !/^image\//.test(file.type)) return;
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var max = 1200;
          var w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h) { URL.revokeObjectURL(url); return; }
          var scale = Math.min(1, max / Math.max(w, h));
          if (scale === 1 && file.type === 'image/jpeg' && file.size < 400000) { URL.revokeObjectURL(url); return; }
          var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
          var canvas = document.createElement('canvas');
          canvas.width = cw; canvas.height = ch;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          canvas.toBlob(function (blob) {
            URL.revokeObjectURL(url);
            if (!blob || blob.size >= file.size) return;
            try {
              var dt = new DataTransfer();
              dt.items.add(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
              input.files = dt.files;
            } catch (e) {}
          }, 'image/jpeg', 0.82);
        } catch (e) { URL.revokeObjectURL(url); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); };
      img.src = url;
    });
  })();
  </script>`;
  return layout({ title: `食事を${isEdit ? "編集" : "記録"}`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

function trainingSection(team, member, logs, editable, items) {
  const allItems = items || TRAINING_ITEMS;
  const base = `/t/${esc(team.slug)}/member/${member.id}`;
  let inner = "";
  if (!logs.length) {
    inner = `<p style="font-size:14px;">まだトレーニング記録がありません。${editable ? "ジャンプ・筋力・スイング・走力の記録を、日付つきで残せます。自分で種目を追加することもできます。" : ""}</p>`;
  } else {
    const present = allItems.filter((t) => logs.some((l) => l.item === t.key));
    const bestCards = present.map((t) => {
      const es = logs.filter((l) => l.item === t.key);
      const vals = es.map((e) => num(e.value)).filter((v) => v !== null);
      const bestVal = t.best === "min" ? Math.min(...vals) : Math.max(...vals);
      const bestEntry = es.find((e) => num(e.value) === bestVal);
      return `<div><div class="num">${fmtTrain(bestVal)}<small> ${esc(t.unit)}</small></div>${esc(t.label)}<div class="delta">${fmtLogDate(bestEntry.log_date)}</div></div>`;
    });
    const bestRows = [];
    for (let i = 0; i < bestCards.length; i += 3) {
      const row = bestCards.slice(i, i + 3);
      while (row.length < 3) row.push(`<div style="background:none;border:none;"></div>`);
      bestRows.push(`<div class="grid3" style="margin-bottom:10px;">${row.join("")}</div>`);
    }
    const desc = [...logs].sort((a, b) => (a.log_date < b.log_date ? 1 : a.log_date > b.log_date ? -1 : Number(b.id) - Number(a.id)));
    const rows = desc.map((l) => {
      const t = findTrainingItem(allItems, l.item);
      if (!t) return "";
      const ops = editable ? `<td style="white-space:nowrap;"><a href="${base}/training/${l.id}/edit">編集</a></td><td style="white-space:nowrap;"><form method="POST" action="${base}/training/${l.id}/delete" onsubmit="return confirm('この記録を削除しますか？');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除</button></form></td>` : "";
      return `<tr data-mitem><td>${fmtLogDate(l.log_date)}</td><td style="text-align:left;">${esc(t.label)}</td><td>${fmtTrain(l.value)} ${esc(t.unit)}</td>${ops}</tr>`;
    }).join("");
    inner = `
      <label style="margin-top:0;">現在のベスト</label>
      ${bestRows.join("")}
      ${trainingChartSection(logs, allItems)}
      <table style="margin-top:14px;" data-more="3" data-side="first">
        <tr><th>日付</th><th style="text-align:left;">種目</th><th>記録</th>${editable ? "<th></th><th></th>" : ""}</tr>
        ${rows}
      </table>
      <p class="note">ベストは、時間の種目（秒・分など）は一番速い記録、それ以外は一番大きい記録です。</p>`;
  }
  /* 本人だけの操作エリア：記録の追加・種目の追加・追加した種目の管理（編集・削除）。
     指導者ビュー・管理者ビューでは manage は空になり、閲覧のみになる */
  let manage = "";
  if (editable) {
    const customs = allItems.filter((t) => t.custom);
    const customList = customs.length ? `
      <label style="margin-top:16px;">自分で追加した種目</label>
      ${customs.map((t) => {
        const cnt = logs.filter((l) => l.item === t.key).length;
        return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid #E3E3EC;">
          <span style="font-size:14px;">${esc(t.label)}（${esc(t.unit)}）<span style="color:#767684;"> ・ 記録${cnt}件</span></span>
          <span style="white-space:nowrap;">
            <a href="${base}/training-item/${t.id}/edit">編集</a>
            <form method="POST" action="${base}/training-item/${t.id}/delete" onsubmit="return confirm('この種目と、その記録${cnt}件をすべて削除しますか？');" style="display:inline;margin-left:10px;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除</button></form>
          </span>
        </div>`;
      }).join("")}` : "";
    manage = `
      <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap;">
        <a class="btn orange" href="${base}/training/new">トレーニング記録を追加する</a>
        <a class="btn" href="${base}/training/bulk" style="background:#fff;color:#2B2622;border:1px solid var(--line);">まとめて入力する</a>
        <a class="btn" href="${base}/training-item/new" style="background:#fff;color:#2B2622;border:1px solid var(--line);">種目を追加する</a>
      </div>
      <p class="note">基本の7種目に加えて、自分の種目も追加できます（追加した種目も、推移グラフと「現在のベスト」が自動で出ます）。</p>
      ${customList}`;
  }
  /* 見出し＋カードの包みは呼び出し側（personalPage）の折りたたみセクションが担うため、
     ここではセクションの中身だけを返す（2026-11-23 見本v3の本番反映） */
  return `${inner}${manage}`;
}

function trainingFormPage(team, member, log, error = "", vals = null, items = null) {
  const allItems = items || TRAINING_ITEMS;
  const isEdit = !!log;
  const v = vals || (isEdit
    ? { item: log.item, log_date: log.log_date, value: String(log.value) }
    : { item: allItems[0].key, log_date: todayJst(), value: "" });
  const action = isEdit
    ? `/t/${esc(team.slug)}/member/${member.id}/training/${log.id}/edit`
    : `/t/${esc(team.slug)}/member/${member.id}/training/new`;
  const options = allItems.map((t) => `<option value="${t.key}" ${v.item === t.key ? "selected" : ""}>${esc(t.label)}（${esc(t.unit)}）</option>`).join("");
  const body = `
  <h2>トレーニング記録を${isEdit ? "編集" : "追加"}</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      <label>種目</label>
      <select name="item">${options}</select>
      <label>日付</label>
      <input name="log_date" type="date" required value="${esc(v.log_date)}">
      <label>記録（数値）</label>
      <input name="value" type="number" step="any" min="0" inputmode="decimal" required placeholder="数値を入力" value="${esc(v.value)}">
      <p class="note">数値の範囲：垂直跳び 5〜150cm／スクワット・デッドリフト・ベンチプレス 1〜500kg／スイングスピード 30〜200km/h／50m走・30m走 2〜60秒。自分で追加した種目は、正の数値で入力してください</p>
      <button class="btn" type="submit">${isEdit ? "この内容で保存する" : "この内容で登録する"}</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: `トレーニング記録を${isEdit ? "編集" : "追加"}`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 一括入力フォーム（2026-12-06 本人指示で追加）：日付を1つ選び、その日の分として
   全種目（固定7種目＋本人のカスタム種目）の入力欄を一覧で出す。
   数値を入れた種目だけが記録され、空欄の種目は記録されない */
function trainingBulkFormPage(team, member, error = "", vals = null, items = null) {
  const allItems = items || TRAINING_ITEMS;
  const v = vals || { log_date: todayJst(), values: [] };
  const action = `/t/${esc(team.slug)}/member/${member.id}/training/bulk`;
  const rows = allItems.map((t, i) => `
      <label>${esc(t.label)}（${esc(t.unit)}）</label>
      <input name="bulk_value_${i}" type="number" step="any" min="0" inputmode="decimal" placeholder="数値を入力（空欄なら記録しません）" value="${esc(v.values[i] ?? "")}">`).join("");
  const body = `
  <h2>トレーニング記録をまとめて入力</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      <label>日付</label>
      <input name="log_date" type="date" required value="${esc(v.log_date)}">
      ${rows}
      <p class="note">数値を入れた種目だけが記録されます。空欄の種目は記録されません。</p>
      <p class="note">数値の範囲：垂直跳び 5〜150cm／スクワット・デッドリフト・ベンチプレス 1〜500kg／スイングスピード 30〜200km/h／50m走・30m走 2〜60秒。自分で追加した種目は、正の数値で入力してください</p>
      <button class="btn" type="submit">この内容で登録する</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: "トレーニング記録をまとめて入力", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 種目の追加・編集フォーム（選手本人のカスタム種目）。
   単位は候補（datalist）から選ぶことも、自由に入力することもできる。
   ベストの向き（大きい方が良い／小さい方が良い）は選ばせない：時間系の単位なら
   自動で「小さい方がベスト」、それ以外は「大きい方がベスト」になる旨だけを伝える */
function trainingItemFormPage(team, member, itemRow, error = "", vals = null) {
  const isEdit = !!itemRow;
  const v = vals || (isEdit
    ? { name: String(itemRow.name || ""), unit: String(itemRow.unit || "") }
    : { name: "", unit: "" });
  const action = isEdit
    ? `/t/${esc(team.slug)}/member/${member.id}/training-item/${itemRow.id}/edit`
    : `/t/${esc(team.slug)}/member/${member.id}/training-item/new`;
  const datalist = CUSTOM_UNIT_PRESETS.map((u) => `<option value="${esc(u)}"></option>`).join("");
  const body = `
  <h2>種目を${isEdit ? "編集" : "追加"}</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      <label>種目名</label>
      <input name="name" type="text" required maxlength="30" placeholder="例：立ち幅跳び、反復横跳び、遠投" value="${esc(v.name)}">
      <label>単位</label>
      <input name="unit" type="text" required maxlength="12" list="custom-unit-list" placeholder="例：cm、kg、秒、回" value="${esc(v.unit)}">
      <datalist id="custom-unit-list">${datalist}</datalist>
      <p class="note">単位は候補から選ぶことも、自由に書くこともできます。追加した種目は、あなた専用です（他の選手には表示されません）。</p>
      <p class="note">「現在のベスト」は自動で判定します：時間の単位（秒・分など）は一番速い記録、それ以外は一番大きい記録がベストになります。</p>
      <button class="btn" type="submit">${isEdit ? "この内容で保存する" : "この種目を追加する"}</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: `種目を${isEdit ? "編集" : "追加"}`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* ================= のびしろメモ（独立メモ） =================
   測定回の入力とは別に、選手がいつでも日付つきで書き足せるメモ（2026-11-10 ユーザー指示）。
   測定していない日でも「こういうことを学んだ」と感じたことを、どんどん積み重ねて残せるようにする。
   保存先は memos テーブル（各回のメモ＝records.lecture_note とは別に持つ）。
   表示側では、両方を1つのリストに合流させて個人ページと「メモを見返す」ページに出す。
   測定フォームの各回のメモ欄は従来どおり残し、そちらで書いた分も合流する（二重入力にはしない） */

async function memberMemos(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM memos WHERE member_id = ? ORDER BY memo_date ASC, id ASC").bind(memberId).all();
  return res.results || [];
}

async function getMemo(env, memberId, memoId) {
  return env.DB.prepare("SELECT * FROM memos WHERE id = ? AND member_id = ?").bind(memoId, memberId).first();
}

/* ISO日時（UTC）→ 日本時間の日付キー（YYYY-MM-DD）。各回のメモの並び替え用 */
function jstDateKey(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const j = new Date(d.getTime() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${j.getUTCFullYear()}-${p(j.getUTCMonth() + 1)}-${p(j.getUTCDate())}`;
}

/* 各回のメモ（records.lecture_note）と独立メモ（memos）を1つのリストに合流させる。
   要素: { kind: "round"|"free", dateKey, createdAt, label, body, recordId?, memoId? }
   返り値は古い順（積み重ねの流れ）。個人ページでは逆順（新しい順）にして使う */
function mergedMemoItems(records, memos) {
  const items = [];
  const dateCounts = sameDateCounts(records);
  for (const r of records) {
    const text = String(r.lecture_note || "").trim();
    if (!text) continue;
    items.push({
      kind: "round",
      dateKey: jstDateKey(r.created_at),
      createdAt: String(r.created_at || ""),
      /* 見出しは測定日（R表記）。同じ日の記録が複数あるときだけ回番号を併記する
         （2026-11-23 本人指示で「第N回（日付）」から日付のみに変更） */
      label: recordDateLabel(r, dateCounts),
      body: text,
      recordId: r.id,
      sortId: Number(r.id) || 0,
    });
  }
  for (const m of memos) {
    const text = String(m.body || "").trim();
    if (!text) continue;
    items.push({
      kind: "free",
      dateKey: String(m.memo_date || ""),
      createdAt: String(m.created_at || ""),
      label: fmtLogDate(m.memo_date),
      body: text,
      memoId: m.id,
      sortId: Number(m.id) || 0,
    });
  }
  items.sort((a, b) =>
    (a.dateKey < b.dateKey ? -1 : a.dateKey > b.dateKey ? 1 : 0) ||
    (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
    (a.sortId - b.sortId));
  return items;
}

function parseMemoForm(f) {
  const date = String(f.memo_date || "").trim();
  if (!validLogDate(date)) return { error: "日付を正しく入力してください。" };
  const text = String(f.body || "").trim();
  if (!text) return { error: "メモの内容を入力してください。" };
  if (text.length > 2000) return { error: "メモは2000文字以内で入力してください。" };
  return { date, body: text };
}

function memoFormPage(team, member, memo, error = "", vals = null) {
  const isEdit = !!memo;
  const v = vals || (isEdit
    ? { memo_date: memo.memo_date, body: memo.body }
    : { memo_date: todayJst(), body: "" });
  const action = isEdit
    ? `/t/${esc(team.slug)}/member/${member.id}/memo/${memo.id}/edit`
    : `/t/${esc(team.slug)}/member/${member.id}/memo/new`;
  const body = `
  <h2>のびしろメモを${isEdit ? "編集" : "書く"}</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}">
      <p style="font-weight:800;">${esc(member.name)} さん</p>
      <label>日付</label>
      <input name="memo_date" type="date" required value="${esc(v.memo_date)}">
      <label>メモ</label>
      <textarea name="body" rows="5" required placeholder="例：練習前の補食の大切さが分かった／水分のとり方を変えてみようと思った">${esc(v.body)}</textarea>
      <p class="note">講習で学んだことや、日々の練習で感じたことを書いてください。測定の日でなくても、いつでも書き足せます。</p>
      <button class="btn" type="submit">${isEdit ? "この内容で保存する" : "この内容で残す"}</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: `のびしろメモを${isEdit ? "編集" : "書く"}`, headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 「メモを見返す」専用ページ：その選手のメモすべて（各回のメモ＋独立メモ）を、
   折りたたみなしで時系列（古い順）に一画面に並べる。閲覧専用
   （独立メモの編集・削除は個人ページのメモ欄から行う） */
function memosAllPage(team, member, records, memos, coachView = false) {
  const items = mergedMemoItems(records, memos);
  const base = `/t/${esc(team.slug)}/member/${member.id}`;
  const list = items.length ? items.map((it) => `
        <div class="tl-item">
          <div class="tl-date">${esc(it.label)}</div>
          <p style="font-size:14px;">${esc(it.body)}</p>
        </div>`).join("") : `<p style="font-size:14px;">まだメモがありません。</p>`;
  const body = `
  ${coachView ? `<div class="ok">指導者として閲覧しています（閲覧専用）。</div>
  <p style="margin-bottom:12px;"><a href="/t/${esc(team.slug)}/coach">← 指導者画面（選手一覧）に戻る</a></p>` : ""}
  <h2>のびしろメモ（全${items.length}件）</h2>
  <div class="card">
    <div class="tl">
      ${list}
    </div>
    <p class="note">講習で印象に残ったこと・勉強になったことや、日々の気づきの積み重ねです。古いものから順に並んでいます。</p>
  </div>
  <p><a href="${base}">← 個人ページに戻る</a></p>`;
  return layout({ title: `${member.name} さんののびしろメモ`, headerSub: `${team.name}｜${member.name} さんのメモ`, body, badge: teamBadge(team) });
}

/* ================= 指導者からの一言コメント =================
   指導者が選手の個人ページ（指導者ビュー）から、その選手宛てに短いコメントを残せる機能
   （2026-11-14 ユーザー承認）。面談や測定のあとに一言残すことで、選手の意識づけにつなげる。
   - 書き込み・編集・削除は、そのチームの指導者セッションだけ（選手本人・他選手・管理者は不可。
     管理者は管理画面と個人ページで閲覧のみ）。ルート側の coachCommentGuard で担保する
   - 選手は自分の個人ページで読むだけ（返信機能は付けない）
   - 見られるのは当該選手・自チームの指導者・運営だけ。他チーム・他選手には一切出ない
   - 本文は必須・500文字まで
   - 2026-11-29 追加：指導者画面から全員へ同じコメントを一斉送信する機能（/coach/broadcast-comment）。
     選手ごとに通常のコメント行を複製して作る（broadcast=1）ため、表示は個別コメントと同じ */

async function memberCoachComments(env, memberId) {
  const res = await env.DB.prepare("SELECT * FROM coach_comments WHERE member_id = ? ORDER BY created_at DESC, id DESC").bind(memberId).all();
  return res.results || [];
}

async function getCoachComment(env, memberId, commentId) {
  return env.DB.prepare("SELECT * FROM coach_comments WHERE id = ? AND member_id = ?").bind(commentId, memberId).first();
}

function parseCoachCommentForm(f) {
  const text = String(f.body || "").trim();
  if (!text) return { error: "コメントを入力してください。" };
  if (text.length > 500) return { error: "コメントは500文字以内で入力してください。" };
  return { body: text };
}

/* コメントの編集専用ページ（指導者セッションでのみ開ける。投稿フォームは個人ページの
   指導者ビューに埋め込み、編集だけはこのページで行う。メモの編集ページと同じ作り） */
function coachCommentFormPage(team, member, comment, error = "", vals = null) {
  const v = vals || { body: comment.body };
  const body = `
  <h2>コメントを編集</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/coach-comment/${comment.id}/edit">
      <p style="font-weight:800;">${esc(member.name)} さんへのコメント</p>
      <label>コメント</label>
      <textarea name="body" rows="4" required maxlength="500">${esc(v.body)}</textarea>
      <p class="note">500文字まで。保存すると、${esc(member.name)} さんの個人ページの表示も新しい内容になります。</p>
      <button class="btn" type="submit">この内容で保存する</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/member/${member.id}">← 個人ページに戻る</a></p>`;
  return layout({ title: "コメントを編集", headerSub: `${team.name}｜${member.name} さん`, body, badge: teamBadge(team) });
}

/* 個人ページの折りたたみセクション（2026-11-23 本人承認の見本v3）。
   見出しバーのタップで開閉する。初期状態は閉じており、開閉は accScript が担う。
   JavaScript 無効時は accScript が html.js を付けないため、CSS 側で全セクションが
   開いた状態で表示される（フォールバック）。meta.open=true のときは初期状態から開く
   （指導者コメントの投稿エラー表示など、閉じたままだと見えない情報を出す場合に使う） */
function accSection(id, title, meta, inner) {
  const m = meta || {};
  return `
  <div class="acc${m.open ? " open" : ""}" id="${id}">
    <button type="button" class="acc-head" aria-expanded="${m.open ? "true" : "false"}"><span class="slash"></span><span class="ttl">${esc(title)}</span>${m.cnt ? `<span class="cnt">${esc(m.cnt)}</span>` : ""}${m.hint ? `<span class="hint">${esc(m.hint)}</span>` : ""}<span class="chev">▽</span></button>
    <div class="acc-body">${inner}</div>
  </div>`;
}

/* チームコード・指導者コードの端末保存（2026-12-03 本人指示「指導者コードとチームコードも保存したい」）。
   ログイン状態の保存（セッション180日）とは別に、ログアウト後やセッション切れ後でも、
   ログイン画面を開いたときにコードが入力欄へあらかじめ入っているようにするための仕組み。
   保存先は利用者端末のブラウザ内（localStorage）だけで、サーバーへは送らず DB にも保存しない。
   対象はログイン系フォーム（action に login／enter／register-start を含むもの）の中の
   name="code"（チームコード）と name="coach_code"（指導者コード）だけ。
   選手のパスワード欄・管理者パスワード欄は対象外（保存しない）。
   layout() 経由で全ページ末尾に入るが、対象フォームが無いページでは何もしない */
function codeSaveScript() {
  return `
      <script>
      (function () {
        var TEAM_KEY = 'nobishiro_team_code';
        var COACH_KEY = 'nobishiro_coach_code';
        function loadCode(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
        function saveCode(k, v) { try { if (v) localStorage.setItem(k, v); } catch (e) {} }
        var savedTeam = loadCode(TEAM_KEY);
        var savedCoach = loadCode(COACH_KEY);
        var forms = document.querySelectorAll('form');
        for (var i = 0; i < forms.length; i++) {
          (function (form) {
            var action = form.getAttribute('action') || '';
            if (!/(login|enter|register-start)/.test(action)) return;
            var codeInput = form.querySelector('input[name="code"]');
            var coachInput = form.querySelector('input[name="coach_code"]');
            if (!codeInput && !coachInput) return;
            if (codeInput && !codeInput.value && savedTeam) codeInput.value = savedTeam;
            if (coachInput && !coachInput.value && savedCoach) coachInput.value = savedCoach;
            form.addEventListener('submit', function () {
              if (codeInput) saveCode(TEAM_KEY, String(codeInput.value || '').trim());
              if (coachInput) saveCode(COACH_KEY, String(coachInput.value || '').trim());
            });
            var note = document.createElement('p');
            note.className = 'note';
            note.style.marginTop = '8px';
            note.textContent = 'この端末にコードを保存します。共用の端末ではご注意ください。';
            if (form.parentNode) form.parentNode.insertBefore(note, form.nextSibling);
          })(forms[i]);
        }
      })();
      </script>`;
}

/* 折りたたみの開閉スクリプト。html に js クラスを付け（この時点で CSS の折りたたみが
   有効になる）、見出しタップで開閉、[data-open] の要素（指導者コメントの帯）からは
   対象セクションを開いてスクロールする */
function accScript() {
  return `
      <script>
      (function () {
        document.documentElement.classList.add('js');
        function setOpen(acc, open) {
          if (open) { acc.classList.add('open'); } else { acc.classList.remove('open'); }
          var head = acc.querySelector('.acc-head');
          if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        var heads = document.querySelectorAll('.acc-head');
        for (var i = 0; i < heads.length; i++) {
          (function (head) {
            head.addEventListener('click', function () {
              var acc = head.parentElement;
              setOpen(acc, !acc.classList.contains('open'));
            });
          })(heads[i]);
        }
        var chips = document.querySelectorAll('[data-open]');
        for (var j = 0; j < chips.length; j++) {
          (function (chip) {
            chip.addEventListener('click', function (e) {
              e.preventDefault();
              var el = document.getElementById(chip.getAttribute('data-open'));
              if (!el) return;
              setOpen(el, true);
              el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
          })(chips[j]);
        }
      })();
      </script>`;
}

async function personalPage(env, team, member, notice = "", ownView = false, coachView = false, commentError = "", mealWeek = "") {
  const records = await memberRecords(env, member.id);
  /* チーム共通の追加項目と、その選手の記録値（推移表・グラフ用。2026-11-27）。
     指導者ビューでも同じ描画を使うため、ここで読み込めば両方に連動する */
  const measureItems = await teamMeasureItems(env, team.id);
  const valuesByRecord = await recordValuesMap(env, member.id);
  /* 目標は、測定記録に紐づく分（改修前の過去データを含む）と独立記録（goals）を
     作成日時で合流させた時系列を正とする（2026-11-23 目標の独立化） */
  const goalList = await memberGoals(env, member.id);
  const gEvents = goalEvents(records, goalList);
  const curGoal = currentGoalEvent(gEvents);
  const latest = records.length ? records[records.length - 1] : null;
  /* 神戸国際専用版（2026-12-03 本人指示）：「目標の摂取カロリー（理想体重 × 70kcal）」の表示。
     この専用版では、チームの energy_basis が 'current' のままでも、理想体重が設定されて
     いれば目標カロリーを主表示にする（本人ビュー・指導者ビュー共通で同じ表示にする）。
     理想体重が未設定の選手には数値を出さず、最初の測定（測定シート）で設定できる旨の
     案内にする。測定がまだ無い選手の表示でも同じヘルパーを使う */
  const targetCalorieHtml = () => {
    const ic = idealWeightCalc(member);
    if (ic) {
      let curWeightRec = null;
      for (let i = records.length - 1; i >= 0; i--) {
        if (num(records[i].weight) !== null) { curWeightRec = records[i]; break; }
      }
      const detailParts = [`理想体重 ${fmt1(ic.idealWeight)}kg × 70kcal`];
      if (curWeightRec) detailParts.push(`いまの体重 ${fmt1(curWeightRec.weight)}kg（${fmtDateR(curWeightRec.created_at)}の測定）`);
      return `
    <div class="dash-cal">
      <div class="dash-h">目標の摂取カロリー（理想体重 × 70kcal）</div>
      <div class="num" style="font-size:34px;">約 ${fmtInt(ic.kcal)}<small> kcal</small></div>
      <p style="font-size:14px;margin-top:10px;">理想体重（目標体重）<b>${fmt1(ic.idealWeight)}kg</b> × 70kcal で計算した、練習・試合の日の目標です。</p>
      <details style="margin-top:12px;">
        <summary style="cursor:pointer;font-size:13.5px;font-weight:700;"><span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--navy);color:#fff;font-size:13px;font-weight:800;vertical-align:-5px;margin-right:6px;">i</span>計算の内訳・方法</summary>
        <p style="font-size:13.5px;margin-top:8px;">${detailParts.join("・")}</p>
        <p class="note" style="margin-top:6px;">mealpowerの目安です。体調や練習量に合わせて、無理のない範囲で調整してください。理想体重は、測定シートの入力欄やプロフィールで変更できます。</p>
      </details>
    </div>`;
    }
    if (ownView) {
      return `
    <div class="dash-cal">
      <div class="dash-h">目標の摂取カロリー（理想体重 × 70kcal）</div>
      <p style="font-size:14px;margin-top:10px;">理想体重（目標体重）がまだ設定されていません。最初の測定（測定シート）の入力欄で理想体重を入力すると、ここに目標の摂取カロリーが表示されます。</p>
      <p style="margin-top:6px;"><a href="${memberBase}/new">測定を入力する</a>　／　<a href="${memberBase}/profile">プロフィールで理想体重を設定する</a></p>
    </div>`;
    }
    return `
    <div class="dash-cal">
      <div class="dash-h">目標の摂取カロリー（理想体重 × 70kcal）</div>
      <p class="note" style="margin-top:10px;">理想体重（目標体重）が未設定のため、目標の摂取カロリーは表示されていません。最初の測定（測定シート）の入力欄で設定できます。</p>
    </div>`;
  };
  /* のびしろメモ：各回のメモ（records.lecture_note）と独立メモ（memos）を合流させ、
     新しい順に積み上げて表示する。空欄の回は出さない。独立メモは日付だけの見出しで区別する。
     セクション自体は、メモの有無・ビューの種別によらず常に出す（2026-11-23 本人指示で変更。
     以前は指導者・管理者ビューではメモ0件の選手でセクション自体を出さなかったため、
     本人から「メモを書いてない人のセクションが消えている」と指摘があった） */
  const memos = await memberMemos(env, member.id);
  const memoItemsDesc = [...mergedMemoItems(records, memos)].reverse();
  const memberBase = `/t/${esc(team.slug)}/member/${member.id}`;
  /* 指導者からの一言コメント：最新の1件を目立つ枠で出し、残りは履歴として新しい順に並べる。
     本人ビューと指導者ビューでは常に出し（本人には0件のときの案内、指導者には投稿フォームも出す）、
     管理者ビューではコメントがあるときだけ出す。編集・削除の操作は指導者ビューだけに出す
     （実際の書き込み可否はルート側の coachCommentGuard が指導者セッションで担保する） */
  const comments = await memberCoachComments(env, member.id);
  const commentBase = `${memberBase}/coach-comment`;
  const commentTools = (c) => `<p style="font-size:13px;margin-top:4px;"><a href="${commentBase}/${c.id}/edit">編集する</a>　<form method="POST" action="${commentBase}/${c.id}/delete" onsubmit="return confirm('このコメントを削除しますか？');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除する</button></form></p>`;
  const commentDate = (c) => `${fmtDate(c.created_at)}${c.updated_at && c.updated_at !== c.created_at ? "（編集済み）" : ""}`;
  const latestComment = comments.length ? comments[0] : null;
  const olderComments = comments.slice(1);
  /* 指導者コメントは折りたたみセクション（sec-coach）としてページ末尾に置く（見本v3）。
     投稿エラーがあるときは、エラーが見えるよう最初から開いた状態にする */
  const commentsInner = `
      ${latestComment ? `<div style="background:var(--orange-light);border:1.5px solid var(--navy);border-radius:12px;padding:12px 14px;">
        <div class="tl-date">${commentDate(latestComment)}</div>
        <p style="font-size:15px;">${esc(latestComment.body)}</p>
        ${coachView ? commentTools(latestComment) : ""}
      </div>` : `<p style="font-size:14px;">まだコメントはありません。</p>`}
      ${olderComments.length ? `<div class="tl" data-more="3" data-side="first" style="margin-top:12px;">
        ${olderComments.map((c) => `
        <div class="tl-item" data-mitem>
          <div class="tl-date">${commentDate(c)}</div>
          <p style="font-size:14px;">${esc(c.body)}</p>
          ${coachView ? commentTools(c) : ""}
        </div>`).join("")}
      </div>` : ""}
      ${coachView ? `
      ${commentError ? `<div class="error" style="margin-top:12px;">${esc(commentError)}</div>` : ""}
      <form method="POST" action="${commentBase}/new" style="margin-top:12px;">
        <label>${esc(member.name)} さんへのコメントを書く</label>
        <textarea name="body" rows="3" required maxlength="500" placeholder="例：体重が増えてきましたね。この調子で朝ごはんを続けましょう"></textarea>
        <p class="note">500文字まで。書いたコメントは、${esc(member.name)} さんの個人ページに表示されます（他の選手には見えません）。</p>
        <button class="btn orange" type="submit">コメントを書く</button>
      </form>` : ""}
      ${ownView ? `<p class="note">指導者からの一言コメントです。面談や測定のあとに届きます。</p>` : ""}`;
  const commentsAcc = (ownView || coachView || comments.length)
    ? accSection("sec-coach", "指導者からのコメント", { cnt: comments.length ? `${comments.length}件` : "", hint: "最新1件＋履歴", open: !!commentError }, commentsInner)
    : "";
  /* ダッシュボードに出す「コメントが届いています」の帯（見本v3）。タップで
     指導者コメントのセクションを開いてスクロールする（accScript の data-open） */
  const commentChip = latestComment ? `<a class="comment-chip" href="#sec-coach" data-open="sec-coach"><span class="dot"></span><span><span class="t1">指導者からコメントが届いています</span><br><span class="t2">「${esc(latestComment.body.length > 40 ? latestComment.body.slice(0, 40) + "…" : latestComment.body)}」</span></span></a>` : "";
  const notesInner = `
      ${memoItemsDesc.length ? `<div class="tl" data-more="3" data-side="first">
        ${memoItemsDesc.map((it) => `
        <div class="tl-item" data-mitem>
          <div class="tl-date">${esc(it.label)}</div>
          <p style="font-size:14px;">${esc(it.body)}</p>
          ${ownView && it.kind === "round" ? `<p style="font-size:13px;margin-top:4px;"><a href="${memberBase}/edit/${it.recordId}">この回を編集する</a></p>` : ""}
          ${coachView && it.kind === "round" ? `<p style="font-size:13px;margin-top:4px;"><a href="${memberBase}/coach-edit/${it.recordId}">この回を編集する</a></p>` : ""}
          ${ownView && it.kind === "free" ? `<p style="font-size:13px;margin-top:4px;"><a href="${memberBase}/memo/${it.memoId}/edit">編集する</a>　<form method="POST" action="${memberBase}/memo/${it.memoId}/delete" onsubmit="return confirm('このメモを削除しますか？');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除する</button></form></p>` : ""}
        </div>`).join("")}
      </div>` : (ownView
        ? `<p style="font-size:14px;">まだメモがありません。学んだこと・感じたことを、その日のうちに書き残せます。</p>`
        : `<p style="font-size:14px;">まだメモがありません。</p>`)}
      ${ownView ? `<a class="btn orange" href="${memberBase}/memo/new">のびしろメモを書く</a>` : ""}
      ${memoItemsDesc.length ? `<p style="margin-top:10px;"><a href="${memberBase}/memos">メモを見返す（全部見る）</a></p>` : ""}
      <p class="note">講習で学んだことや日々の気づきを、ここに書き残せます。</p>`;
  /* メモ0件でもセクションは必ず出す（2026-11-23 本人指示。指導者ビューで
     メモ0件の選手を開くとセクション自体が無く「消えた」ように見えたため） */
  const notesAcc = accSection("sec-memo", "のびしろメモ", { cnt: memoItemsDesc.length ? `${memoItemsDesc.length}件` : "", hint: "学んだことを書き残す" }, notesInner);
  /* 「いまの目標」は、身体・行動を分けず1つの目標として出す（2026-11-17 目標欄の統合）。
     出所は合流済みの時系列（gEvents）から決めるため、独立フォームで設定した目標も、
     改修前に測定記録へ保存された目標も、同じ扱いで最新判定される。
     目標も「どうなりたいか」も無い場合は「—」の羅列にせず「目標は未設定です」と表示する
     （2026-11-17 記録の全項目任意化に伴う対応） */
  const goalNowParts = [];
  if (curGoal) {
    if (curGoal.goal) {
      goalNowParts.push(`<div style="font-weight:800;">目標：${esc(curGoal.goal)}</div>`);
    }
    if (curGoal.aspiration) {
      goalNowParts.push(`<p style="font-size:13.5px;margin-top:6px;">達成したらどうなりたいか：「${esc(curGoal.aspiration)}」</p>`);
    }
  }
  const goalNowHtml = goalNowParts.length ? goalNowParts.join("") : `<div style="font-weight:800;">目標は未設定です</div>`;
  /* 目標と振り返りのセクション（測定の有無にかかわらず出す。本人ビューでは
     独立フォームへの導線ボタンもここに置く） */
  /* 目標履歴の見出しも測定日（R表記）で出す。同じ日に測定由来のイベントが複数あるときだけ、
     判別のために回番号を併記する（recordDateLabel） */
  const goalRecDateCounts = sameDateCounts(gEvents.filter((e) => e.kind === "record").map((e) => ({ created_at: e.at })));
  const goalAcc = accSection("sec-goal", "目標と振り返り", { cnt: curGoal ? fmtDateR(curGoal.at) : "", hint: "いまの目標＋履歴" }, `
      <div class="goal-now">
        ${goalNowHtml}
      </div>
      ${ownView ? `<p style="margin-top:12px;"><a class="btn orange" href="${memberBase}/goal">目標を設定・変更する</a></p>` : ""}
      ${gEvents.length ? `<div class="tl" data-more="3" data-side="last" style="margin-top:16px;">
        ${gEvents.map((e) => `
        <div class="tl-item" data-mitem>
          <div class="tl-date">${e.kind === "record" ? `${recordDateLabel({ created_at: e.at, round: e.round }, goalRecDateCounts)}の測定` : fmtDateR(e.at)}${e.rating ? "｜振り返り" : (e.goal ? "｜目標を設定" : "")}</div>
          ${e.rating ? `<p style="font-size:14px;"><span class="stars">${esc(stars(e.rating))}</span> ${esc(RATING_LABELS[e.rating] || "")}</p>` : ""}
          ${e.effort ? `<p style="font-size:14px;">工夫したこと：「${esc(e.effort)}」</p>` : ""}
          ${e.goal ? `<p style="font-size:14px;">${esc(e.goal)}</p>` : ""}
          ${ownView && e.kind === "record" ? `<p style="font-size:13px;margin-top:6px;"><a href="/t/${esc(team.slug)}/member/${member.id}/edit/${e.rec.id}">この回を編集する</a>　<form method="POST" action="/t/${esc(team.slug)}/member/${member.id}/delete/${e.rec.id}" onsubmit="return confirm('${fmtDateR(e.at)}の記録を削除しますか？元に戻せません。');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除する</button></form></p>` : ""}
          ${coachView && e.kind === "record" ? `<p style="font-size:13px;margin-top:6px;"><a href="/t/${esc(team.slug)}/member/${member.id}/coach-edit/${e.rec.id}">この回を編集する</a></p>` : ""}
        </div>`).join("")}
      </div>` : ""}
      <p class="note">目標の設定・振り返りは、測定の入力とは別に、このページからいつでも行えます。</p>`);
  /* 顔写真（2026-12-03 追加）：プロフィール部分に出す。本人ビュー・指導者ビュー共通。
     未登録の選手は頭文字のプレースホルダになる（facePhotoBlockHtml） */
  const facePhotoRow = await getProfilePhoto(env, member.id);
  const facePhotoBlock = facePhotoBlockHtml(team, member, profilePhotoHasEntity(facePhotoRow), 72);
  let body = "";
  if (notice) body += `<div class="ok">${esc(notice)}</div>`;
  if (coachView) {
    body += `<div class="ok">指導者として閲覧しています（選手本人と同じ表示です）。測定値の入力と記録の編集ができます。</div>
    <p style="margin-bottom:12px;"><a href="/t/${esc(team.slug)}/coach">← 指導者画面（選手一覧・まとめ）に戻る</a></p>
    <div class="card" style="margin-bottom:10px;padding:12px 14px;">
      ${facePhotoBlock}
      <p style="font-size:13px;">パスワード（指導者だけに表示）：${hasCustomPin(member) ? `<b>${esc(member.pw_plain || "")}</b>（自分の好きな数字）` : "電話番号がパスワードです"}</p>
      <p style="font-size:13px;margin-top:6px;">プロフィール：${hasProfile(member) ? `<b>${esc(sexLabel(member))}</b>／生年月日：<b>${esc(fmtBirthdate(member.birthdate))}</b>（${ageOnJstDate(member.birthdate, new Date())}歳）` : "未登録（生年月日・性別）"}／競技：${memberSportEntry(member) ? `<b>${esc(memberSportLabel(member))}</b>` : "未選択（チームの設定で計算）"}／理想体重：${idealWeightOf(member) !== null ? `<b>${fmt1(idealWeightOf(member))}kg</b>` : "未設定"}／学年：${gradeOf(member) !== null ? `<b>${gradeOf(member)}年</b>` : "未設定"}</p>
      <p class="note" style="margin-top:4px;">パスワードを忘れた本人には、この数字を伝えてください。プロフィールは目安の摂取カロリーの計算に使います（この表示は本人の画面には出ません）。</p>
      <p style="font-size:13px;margin-top:10px;"><a href="/t/${esc(team.slug)}/member/${member.id}/coach-new">測定を入力する</a>　<a href="/t/${esc(team.slug)}/member/${member.id}/coach-profile">選手情報を編集する</a>　<a href="/t/${esc(team.slug)}/member/${member.id}/coach-delete" style="color:#B3261E;">この選手を削除する</a></p>
      <p class="note" style="margin-top:4px;">測定の入力・編集、選手情報の編集、選手の削除は指導者のみ。測定記録の削除は選手本人のみです。</p>
    </div>`;
  }
  /* 個人ページ上部の表示整理（2026-12-04 本人指示）：ロゴ（.plogo）は大きさ・置き方とも
     従来どおり。プロフィール欄・プッシュ通知カードの案内文を短くし、カード間の余白を
     少し詰めた（表示の整理のみで、機能・データ・文言の意味は変えていない）。
     指導者ビューのカード・バナー文も同じ方針で短くしてある */
  if (ownView) {
    body += `<form method="POST" action="/t/${esc(team.slug)}/member-logout" style="text-align:right;"><button type="submit" style="background:#fff;border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:12.5px;font-weight:700;cursor:pointer;">ログアウト</button></form>
    <p class="note">このページは本人だけが見られます。</p>
    <div class="card" style="padding:12px 14px;margin-bottom:10px;">
      ${facePhotoBlock}
      <p style="font-size:13px;">パスワードは、いま <b>${hasCustomPin(member) ? "自分の好きな数字" : "電話番号"}</b> になっています。<a href="/t/${esc(team.slug)}/member/${member.id}/password">パスワードの設定を変更する</a></p>
      ${hasProfile(member) ? `<p style="font-size:13px;margin-top:6px;">プロフィール：<b>${esc(sexLabel(member))}</b>／生年月日：<b>${esc(fmtBirthdate(member.birthdate))}</b>（${ageOnJstDate(member.birthdate, new Date())}歳）${gradeOf(member) !== null ? `／学年：<b>${gradeOf(member)}年</b>` : ""}${memberSportEntry(member) ? `／競技：<b>${esc(memberSportLabel(member))}</b>` : ""}${idealWeightOf(member) !== null ? `／理想体重：<b>${fmt1(idealWeightOf(member))}kg</b>` : ""}　<a href="/t/${esc(team.slug)}/member/${member.id}/profile">プロフィールを変更する</a></p>
      <p class="note" style="margin-top:4px;">目安カロリーの計算に使います。</p>` : `<p style="font-size:13px;margin-top:6px;">プロフィール（生年月日・性別）が未登録です。登録すると、「目安の摂取カロリー」がより正確に計算できます。${gradeOf(member) !== null ? `学年は <b>${gradeOf(member)}年</b> で登録されています。` : ""}　<a href="/t/${esc(team.slug)}/member/${member.id}/profile">プロフィールを登録する</a></p>`}
    </div>`;
  }
  /* プッシュ通知の案内・設定カード（本人ビューだけ。2026-12-04 本人指示で追加）。
     指導者ビュー・管理者ビューには出さない（購読は本人の端末の操作のため） */
  if (ownView) {
    body += pushNoticeHtml(team, member);
  }
  if (!latest) {
    body += `
    <h2>まだ記録がありません</h2>
    <div class="card">
      <p style="font-size:14px;">測定会で最初の記録を入力すると、ここにあなたの測定結果と目標が表示されます。</p>
      ${coachView ? `<a class="btn" href="/t/${esc(team.slug)}/member/${member.id}/coach-new">第1回の記録を入力する</a>` : `<a class="btn" href="/t/${esc(team.slug)}/member/${member.id}/new">第1回の記録を入力する</a>`}
    </div>
    ${targetCalorieHtml()}
    ${goalAcc}${notesAcc}`;
  } else {
    const box = (label, val, unit, deltaText, hot = false, srcRec = null) => `<div${hot ? ` class="hot"` : ""}><div class="num">${fmt1(val)}${unit ? `<small> ${unit}</small>` : ""}</div>${esc(label)}<div class="delta">${esc(deltaText)}</div>${srcRec && Number(srcRec.id) !== Number(latest.id) ? `<div style="font-size:10.5px;color:#5D5D68;margin-top:2px;">${fmtDateR(srcRec.created_at)}の測定</div>` : ""}</div>`;
    /* ダッシュボードのタイルは「項目ごとの最新値」で出す（2026-12-01 本人指示）。
       最新の回に体重だけ入力された場合でも、他の項目は「値が入っている直近の回」の
       値を出す。前回比は、その項目が入っている1つ前の記録との差で計算する。
       除脂肪量は、体重と体脂肪率の両方がそろった最新の回から計算する
       （目安カロリーの方式A＝calcRecA と同じ考え方）。
       値の出どころが最新の回ではないタイルには、その回の日付を小さく添える。
       見出しの「最新」日付は、最新の回そのものの日付のまま維持する */
    const latestOf = (getVal) => {
      let cur = null, curRec = null, prv = null;
      for (let i = records.length - 1; i >= 0; i--) {
        const v = getVal(records[i]);
        if (v === null) continue;
        if (curRec === null) { cur = v; curRec = records[i]; }
        else { prv = v; break; }
      }
      return { cur, curRec, prv };
    };
    const tile = (label, getVal, unit, hot = false) => {
      const s = latestOf(getVal);
      if (s.cur === null) return box(label, null, unit, "—", hot);
      return box(label, s.cur, unit, s.prv === null ? "初回" : fmtDelta(s.cur, s.prv), hot, s.curRec);
    };
    /* 目安の摂取カロリー：チームのエネルギー算出基準（teams.energy_basis）で分岐する
       （2026-12-03 本人指示）。'ideal' のチームは新方式「理想体重×70kcal」で出し、
       それ以外（既定の 'current'）は従来どおり下記の2方式の平均で出す。
       現行方式：JISS式（方式A）と基礎代謝基準値方式（方式B）の平均で出す（2026-11-17 改修）。
       方式Aは体重と体脂肪率の両方がそろった最新の回、方式Bは体重のある最新の回＋プロフィール
       （生年月日・性別）から計算する。両方そろえば平均、片方だけならその値、どちらも
       計算できない選手にはカード自体を出さない。指導者ビューでも同じカードを出す。
       PALは calcPalInfo で決める：選手の競技（プロフィール）が保存されていればその競技の
       標準PAL、未保存ならチーム設定（チームの競技・PAL） */
    let calorieDash = "";
    if (energyBasisOf(team) === "ideal") {
      /* 新方式「理想体重 × 70kcal」（2026-12-03 本人指示）：チームのエネルギー算出基準が
         'ideal' のチームでは、目安の摂取カロリー ＝ 選手本人が設定した理想体重 × 70kcal
         （係数70は固定）で出す。PAL・生年月日・性別は使わない。
         理想体重が未設定の選手には数値を出さず、本人ビューでは設定を促す表示、
         指導者ビューでは未設定であることが分かる表示にする。
         増量の目安（＋500〜1,000kcal）と減量の注意文は現行方式と同じ文言をそのまま使う
         （理想体重は目標体重であり、そこへ向けた増量の目安として実態に合うため） */
      const ic = idealWeightCalc(member);
      if (ic) {
        let curWeightRec = null;
        for (let i = records.length - 1; i >= 0; i--) {
          if (num(records[i].weight) !== null) { curWeightRec = records[i]; break; }
        }
        const idealDetailParts = [`理想体重 ${fmt1(ic.idealWeight)}kg × 70kcal`];
        if (curWeightRec) idealDetailParts.push(`いまの体重 ${fmt1(curWeightRec.weight)}kg（${fmtDateR(curWeightRec.created_at)}の測定）`);
        calorieDash = `
    <div class="dash-cal">
      <div class="dash-h">目安の摂取カロリー（練習・試合の日）</div>
      <div class="num" style="font-size:34px;">約 ${fmtInt(ic.kcal)}<small> kcal</small></div>
      <p style="font-size:14px;margin-top:10px;">増量したい場合は <b>＋500〜1,000kcal</b> が目安です（2週間で1〜2kg増量の目安／約${fmtInt(ic.kcal + 500)}〜${fmtInt(ic.kcal + 1000)}kcal）。</p>
      <p class="note" style="margin-top:6px;">減量したい場合は、目標にあわせてカロリーを制限する必要があります。</p>
      <details style="margin-top:12px;">
        <summary style="cursor:pointer;font-size:13.5px;font-weight:700;"><span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--navy);color:#fff;font-size:13px;font-weight:800;vertical-align:-5px;margin-right:6px;">i</span>計算の内訳・方法</summary>
        <p style="font-size:13.5px;margin-top:8px;">理想体重（目標体重）${fmt1(ic.idealWeight)}kg × 70kcal で計算しています。</p>
        <p style="font-size:13.5px;margin-top:4px;">${idealDetailParts.join("・")}</p>
        <p class="note" style="margin-top:6px;">チームの設定により、理想体重（目標体重）×70kcalで計算した、mealpowerの目安です。体調や練習量に合わせて、無理のない範囲で調整してください。</p>
      </details>
    </div>`;
      } else if (ownView) {
        calorieDash = `
    <div class="dash-cal">
      <div class="dash-h">目安の摂取カロリー（練習・試合の日）</div>
      <p style="font-size:14px;margin-top:10px;">このチームでは、理想体重（目標体重）をもとに目安の摂取カロリーを計算します。理想体重を設定すると、ここに目安が表示されます。</p>
      <p style="margin-top:6px;"><a href="${memberBase}/profile">理想体重を設定する</a></p>
    </div>`;
      } else {
        calorieDash = `
    <div class="dash-cal">
      <div class="dash-h">目安の摂取カロリー（練習・試合の日）</div>
      <p class="note" style="margin-top:10px;">理想体重（目標体重）が未設定のため、目安の摂取カロリーは表示されていません。</p>
    </div>`;
      }
    } else {
    const palInfo = calcPalInfo(team, member);
    const pal = palInfo.pal;
    let calcRecA = null, calcRecB = null;
    for (let i = records.length - 1; i >= 0; i--) {
      if (!calcRecA && num(records[i].weight) !== null && num(records[i].fat_pct) !== null) calcRecA = records[i];
      if (!calcRecB && num(records[i].weight) !== null) calcRecB = records[i];
      if (calcRecA && calcRecB) break;
    }
    const jc = calcRecA ? jissCalc(calcRecA, pal) : null;
    const sc = calcRecB ? stdBmrCalc(calcRecB, member, pal) : null;
    if (jc || sc) {
      const mainKcal = jc && sc ? Math.round(((jc.kcalRaw + sc.kcalRaw) / 2) / 10) * 10 : (jc ? jc.kcal : sc.kcal);
      /* 計算に使った測定は、回番号ではなく測定日（R表記）で示す（2026-11-23 本人指示） */
      const usedDates = [...new Set([jc ? calcRecA : null, sc ? calcRecB : null].filter((r) => r && r.round !== latest.round).map((r) => fmtDateR(r.created_at)))];
      const roundNote = usedDates.length ? `※${usedDates.join("・")}の測定から計算しています` : "";
      const methodLine = jc && sc
        ? `JISS式 約${fmtInt(jc.kcalRaw)}kcal／基礎代謝方式 約${fmtInt(sc.kcalRaw)}kcal の平均です。`
        : (jc ? "JISS式による計算です。" : "基礎代謝方式による計算です。");
      const detailParts = [];
      if (sc) detailParts.push(`基礎代謝量 約${fmtInt(sc.bmr)}kcal`);
      if (jc) detailParts.push(`除脂肪量 ${jc.ffm.toFixed(1)}kg`);
      if (jc && !sc) detailParts.push(`基礎代謝量 約${fmtInt(jc.bmr)}kcal`);
      detailParts.push(palInfo.fromMember
        ? `活動レベル ${pal.toFixed(2).replace(/0$/, "")}（${esc(palInfo.label)}の標準値）`
        : `活動レベル ${pal.toFixed(2).replace(/0$/, "")}（${esc(palInfo.label)}・チームの設定）`);
      const sourceNote = jc && sc
        ? "JISS式と基礎代謝基準値から計算した、mealpower独自の目安です。活動レベルは、練習・試合の日の活動量を想定した値です。体調や練習量に合わせて、無理のない範囲で調整してください。"
        : "活動レベルは、練習・試合の日の活動量を想定した値です。体調や練習量に合わせて、無理のない範囲で調整してください。";
      const profileGuide = !hasProfile(member) ? (ownView
        ? `<p style="font-size:13.5px;margin-top:10px;">生年月日と性別を登録すると、基礎代謝方式との平均で、目安の計算がより正確になります。</p>
      <p style="margin-top:6px;"><a href="${memberBase}/profile">プロフィールを登録する</a></p>`
        : `<p class="note" style="margin-top:10px;">生年月日と性別が未登録のため、JISS式のみで計算しています。登録されると、基礎代謝方式との平均で計算できます。</p>`) : "";
      /* 常時表示は「大きな目安カロリー＋増量の目安＋減量の注意文（小さく1行）」に絞り、
         内訳・計算方法の説明はⓘ（details/summary）の開閉に寄せる
         （2026-11-17 ユーザー指摘「文字が増えて見にくい」）。
         減量の注意文は、見落とされると困る注意喚起のためⓘには入れず、増量の行の直下に
         小さく常時表示する（2026-11-17 ユーザー指示。減量側の数値計算は入れない）。
         details/summary なので JavaScript 無効でも開閉できる。プロフィール未登録時の登録案内は
         登録を促す必要があるため、従来どおり常時表示のままにする。
         見出しは「目安の摂取カロリー（練習・試合の日）」とし、この数値が練習・試合の日の
         目安であることを明示する（2026-11-17 ユーザー決定。活動レベルは練習・試合の日を
         想定した値である旨もⓘ内の出典注記に含める） */
      /* ダッシュボード内では見出し＋カードではなく、ダッシュボード内の
         カロリーブロック（dash-cal）として出す（見本v3）。中身・文言は従来どおり */
      calorieDash = `
    <div class="dash-cal">
      <div class="dash-h">目安の摂取カロリー（練習・試合の日）</div>
      <div class="num" style="font-size:34px;">約 ${fmtInt(mainKcal)}<small> kcal</small></div>
      <p style="font-size:14px;margin-top:10px;">増量したい場合は <b>＋500〜1,000kcal</b> が目安です（2週間で1〜2kg増量の目安／約${fmtInt(mainKcal + 500)}〜${fmtInt(mainKcal + 1000)}kcal）。</p>
      <p class="note" style="margin-top:6px;">減量したい場合は、目標にあわせてカロリーを制限する必要があります。</p>
      <details style="margin-top:12px;">
        <summary style="cursor:pointer;font-size:13.5px;font-weight:700;"><span style="display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--navy);color:#fff;font-size:13px;font-weight:800;vertical-align:-5px;margin-right:6px;">i</span>計算の内訳・方法</summary>
        <p style="font-size:13.5px;margin-top:8px;">${methodLine}</p>
        <p style="font-size:13.5px;margin-top:4px;">${detailParts.join("・")}</p>
        ${roundNote ? `<p style="font-size:13.5px;margin-top:4px;">${roundNote}</p>` : ""}
        <p class="note" style="margin-top:6px;">${sourceNote}</p>
      </details>
      ${profileGuide}
    </div>`;
    }
    }
    /* 神戸国際専用版（2026-12-03 本人指示）：上記の energy_basis 分岐で組み立てた
       calorieDash は使わず、目標の摂取カロリー（理想体重×70kcal）を主表示に差し替える。
       理想体重が入っていれば basis が 'current' でも目標カロリーが出て、未設定なら
       数値を出さず設定の案内になる（targetCalorieHtml に集約。本人・指導者で共通） */
    calorieDash = targetCalorieHtml();
    /* ダッシュボード内の「現在の目標」（見本v3）。カロリーの直下に常時表示する。
       出所は合流済みの時系列（curGoal）で、独立フォームで設定した目標もここに出る。
       目標が無い選手では、指導者ビューには出さず、本人ビューにだけ
       「未設定＋設定ボタン」のカードを出す（セクション内では従来どおり
       「目標は未設定です」と出す） */
    const goalDash = curGoal ? `
      <div class="goal-card">
        <div class="gt">◎ 現在の目標（${esc(goalSetLabel(curGoal))}）</div>
        ${curGoal.goal ? `<div class="gb">${esc(curGoal.goal)}</div>` : ""}
        ${curGoal.aspiration ? `<p style="font-size:15px;margin-top:7px;line-height:1.55;">達成したらどうなりたいか：「${esc(curGoal.aspiration)}」</p>` : ""}
        ${ownView ? `<p style="margin-top:8px;"><a href="${memberBase}/goal">目標を設定・変更する</a></p>` : ""}
      </div>` : (ownView ? `
      <div class="goal-card">
        <div class="gt">◎ 現在の目標</div>
        <div class="gb">目標は未設定です</div>
        <p style="margin-top:8px;"><a href="${memberBase}/goal">目標を設定する</a></p>
      </div>` : "");
    /* ダッシュボード（見本v3）：測定タイル（項目ごとの最新値）＋カロリー＋現在の目標＋
       指導者コメントの帯を先頭に集約し、詳細は下の折りたたみセクションに寄せる。
       「第N回の記録を入力する」ボタンは従来どおりダッシュボード内に常時見える形で残す */
    body += `
    <div class="dash">
      <div class="dash-head"><span class="t">${esc(member.name)} さんの今の状態</span><span class="en">Current Stats</span><span class="date">最新 ${fmtDateR(latest.created_at)}</span></div>
      ${commentChip}
      <div class="dash-stats">
        ${tile("身長", (r) => num(r.height), "cm")}
        ${tile("体重", (r) => num(r.weight), "kg", true)}
        ${tile("筋肉量", (r) => num(r.muscle), "kg")}
        ${tile("体脂肪率", (r) => num(r.fat_pct), "%")}
        ${tile("除脂肪量", (r) => ffmOf(r), "kg")}
        ${tile("骨格筋率", (r) => num(r.smr_pct), "%")}
        ${tile("FFMI", (r) => num(r.ffmi), "")}
      </div>
      <p style="font-size:12.5px;margin-top:10px;">測定回数：${records.length}回目（次回は第${latest.round + 1}回）</p>
      ${calorieDash}
      ${goalDash}
      ${coachView ? "" : `<a class="btn" href="/t/${esc(team.slug)}/member/${member.id}/new">第${latest.round + 1}回の記録を入力する</a>`}
    </div>`;
    /* 測定の推移は、開いた時点で最初から見えるように初期状態で開いておく
       （2026-11-23 本人指示「最初から測定記録が見えてほしい」。閉じる操作は従来どおり可能）
       神戸国際専用版（2026-12-03 本人指示「測定記録の編集をできるようにしてほしい」）：
       推移表のいちばん下に、本人ビューでのみ各回の「編集する」リンクの行を足し、
       測定記録の場所からそのまま編集へ進めるようにした（従来は目標履歴・メモ履歴の
       中にしか編集リンクがなく、見つけにくかった）。
       2026-12-03 の本人追加指示で、指導者ビューにも同じ場所へ「編集する」リンクの
       行（coach-edit 行き）を足した（記録の削除は指導者ビューには出さない） */
    const recDateCounts = sameDateCounts(records);
    body += accSection("sec-chart", "測定の推移", { cnt: `${records.length}回分`, hint: "グラフ＋数値表", open: true }, `
      ${chartSection(records, measureItems, valuesByRecord)}
      <table data-more-cols="3">
        <tr><th>項目</th>${records.map((r) => { const p = recordDateParts(r, recDateCounts); return `<th><span class="th-date">${p.date}</span>${p.round ? `<br><span class="th-sub">${p.round}</span>` : ""}</th>`; }).join("")}</tr>
        <tr><td>身長（cm）</td>${records.map((r) => `<td>${fmt1(r.height)}</td>`).join("")}</tr>
        <tr><td>体重（kg）</td>${records.map((r) => `<td>${fmt1(r.weight)}</td>`).join("")}</tr>
        <tr><td>筋肉量（kg）</td>${records.map((r) => `<td>${fmt1(r.muscle)}</td>`).join("")}</tr>
        <tr><td>体脂肪率（%）</td>${records.map((r) => `<td>${fmt1(r.fat_pct)}</td>`).join("")}</tr>
        <tr><td>除脂肪量（kg）</td>${records.map((r) => `<td>${fmt1(ffmOf(r))}</td>`).join("")}</tr>
        <tr><td>骨格筋率（%）</td>${records.map((r) => `<td>${fmt1(r.smr_pct)}</td>`).join("")}</tr>
        <tr><td>FFMI</td>${records.map((r) => `<td>${fmt1(r.ffmi)}</td>`).join("")}</tr>
        ${measureItems.map((it) => `<tr><td>${esc(it.name)}${it.unit ? `（${esc(it.unit)}）` : ""}</td>${records.map((r) => { const vm = valuesByRecord.get(Number(r.id)); return `<td>${vm && vm.has(Number(it.id)) ? fmt1(vm.get(Number(it.id))) : "—"}</td>`; }).join("")}</tr>`).join("")}
        ${ownView ? `<tr><td>編集</td>${records.map((r) => `<td><a href="${memberBase}/edit/${r.id}">編集する</a></td>`).join("")}</tr>` : ""}
        ${coachView ? `<tr><td>編集</td>${records.map((r) => `<td><a href="${memberBase}/coach-edit/${r.id}">編集する</a></td>`).join("")}</tr>` : ""}
      </table>
      ${infoDetails("表の見方", `<p style="font-size:13.5px;margin-top:8px;">除脂肪量は、体重と体脂肪率から自動で計算しています（入力する項目ではありません）。</p>${(ownView || coachView) ? `
        <p style="font-size:13.5px;margin-top:4px;">入力を間違えたときは、その回の「編集する」から直せます（この表のいちばん下の行です）。</p>` : ""}`)}`);
    body += goalAcc;
    body += notesAcc;
  }
  /* トレーニング記録（測定回とは独立。記録の有無にかかわらず表示し、本人のときは追加導線を出す） */
  const tLogs = await memberTrainingLogs(env, member.id);
  const tItems = await memberTrainingItems(env, member.id);
  body += accSection("sec-training", "トレーニング記録", { cnt: tLogs.length ? `${tLogs.length}件` : "", hint: "現在のベスト" }, trainingSection(team, member, tLogs, ownView, tItems));
  /* コンディショニング記録（日々の独立記録。トレーニング記録と並べて表示する。
     指導者ビューでは閲覧のみになる） */
  const cLogs = await memberConditioningLogs(env, member.id);
  body += accSection("sec-cond", "コンディショニング", { cnt: cLogs.length ? `${cLogs.length}件` : "", hint: cLogs.length ? "直近10件の平均" : "" }, conditioningSection(team, member, cLogs, ownView));
  /* 食事記録（写真＋テキストのみ。2026-12-01 追加）。週単位で切り替えて表示し、
     週の指定（?mw=）があるときは最初から開いておく。指導者ビューでも同じ描画で連動する。
     表示のついでに、記録日から3か月を過ぎた写真の自動削除（その選手の分だけ）も行う */
  try { await purgeOldMealPhotos(env, member.id); } catch (e) {}
  const mealLogs = await memberMealLogs(env, member.id);
  const mealPhotoMap = await mealPhotoStateMap(env, member.id);
  const mealCalMap = await memberMealCalorieMap(env, member.id);
  body += accSection("sec-meals", "食事記録", { cnt: mealLogs.length ? `${mealLogs.length}件` : "", hint: "週ごとに表示", open: !!mealWeek }, mealSection(team, member, mealLogs, mealPhotoMap, ownView, mealWeek, mealCalMap));
  /* 指導者からのコメントは、折りたたみセクションの最後に置く（見本v3） */
  body += commentsAcc;
  body += moreFoldScript();
  body += accScript();
  body += purchaseSections(team);
  /* 個人ページのヘッダー。神戸国際専用版では当初、写真ヘッダー（phead）＋ロゴだったが、
     2026-12-03 の追加指示（野球写真がうまく反映されないため一旦消してロゴだけでよい）で
     写真ヘッダーをやめ、通常ヘッダー（layout 既定と同じ体裁）＋ロゴ（.plogo）だけの表示に
     した。「競技：野球」のタグも写真とセットの要素だったため外した。本人ビュー・指導者
     ビューとも同じ描画のため、指導者が見たときも同じく表示される */
  const headerHtml = `
<header>
<div class="badge">${esc(teamBadge(team))}</div>
<div class="brand">のびしろノート</div>
<p>${esc(team.name)}｜${esc(member.name)} さんの個人ページ</p>
</header>
<div class="plogo"><img src="/img/kobe-kokusai-logo.jpg" alt="神戸国際大付属高校硬式野球部（KOBE Kokusai FUZOKU）"></div>`;
  return layout({ title: `${member.name} さんの個人ページ`, headerSub: `${team.name}｜${member.name} さんの個人ページ`, body, badge: teamBadge(team), headerHtml });
}

/* 追加の測定項目の追加・編集フォーム（指導者専用。2026-11-27）。
   項目はチーム全員に共通で、選手の測定入力フォームに任意入力の数値欄として並ぶ */
function measureItemFormPage(team, itemRow, error = "", vals = null) {
  const isEdit = !!itemRow;
  const v = vals || (isEdit
    ? { name: String(itemRow.name || ""), unit: String(itemRow.unit || "") }
    : { name: "", unit: "" });
  const action = isEdit
    ? `/t/${esc(team.slug)}/measure-item/${itemRow.id}/edit`
    : `/t/${esc(team.slug)}/measure-item/new`;
  const body = `
  <h2>測定項目を${isEdit ? "編集" : "追加"}</h2>
  <div class="card">
    ${error ? `<div class="error">${esc(error)}</div>` : ""}
    <form method="POST" action="${action}">
      <label>項目名</label>
      <input name="name" type="text" required maxlength="30" placeholder="例：内臓脂肪レベル、体水分量、タンパク質量" value="${esc(v.name)}">
      <label>単位（なくても大丈夫です）</label>
      <input name="unit" type="text" maxlength="12" placeholder="例：kg、%、レベル" value="${esc(v.unit)}">
      <p class="note">この項目はチーム全員に共通です。追加すると、選手の測定入力フォームに欄が増え、個人ページの推移表・グラフと全記録CSVにも出ます。入力は選手・指導者とも任意です（測っていない回は空欄のままで大丈夫です）。</p>
      ${isEdit ? `<p class="note">項目名・単位を変えても、これまでの記録値はそのまま残ります。</p>` : ""}
      <button class="btn" type="submit">${isEdit ? "この内容で保存する" : "この項目を追加する"}</button>
    </form>
  </div>
  <p><a href="/t/${esc(team.slug)}/coach">← 指導者画面に戻る</a></p>`;
  return layout({ title: `測定項目を${isEdit ? "編集" : "追加"}`, headerSub: `${team.name}｜指導者画面`, body, badge: teamBadge(team) });
}

async function coachPage(env, team, notice = "", opts = {}) {
  const membersRes = await env.DB.prepare("SELECT * FROM members WHERE team_id = ? AND COALESCE(active, 1) = 1 ORDER BY sort ASC, id ASC").bind(team.id).all();
  const members = membersRes.results || [];
  const allRes = await env.DB.prepare("SELECT * FROM records WHERE team_id = ? ORDER BY round ASC, id ASC").bind(team.id).all();
  const allRecs = allRes.results || [];

  /* 選手ごとの最新記録と記録回数（round 昇順で走査し、最後に残ったものがその選手の最新回） */
  const latestByMember = new Map();
  const countByMember = new Map();
  for (const r of allRecs) {
    const mid = Number(r.member_id);
    countByMember.set(mid, (countByMember.get(mid) || 0) + 1);
    latestByMember.set(mid, r);
  }
  /* 選手ごとの「項目ごとの最新値」（値＋出どころの記録）。一覧の測定値とチーム平均は
     こちらを正とする（2026-12-01 本人指示でダッシュボードと統一） */
  const itemsByMember = itemLatestByMember(allRecs);
  const avg = (rows, key) => {
    const vals = rows.map((r) => num(r[key])).filter((v) => v !== null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const avgText = (rows, key) => { const a = avg(rows, key); return a === null ? "—" : a.toFixed(1); };
  /* チーム平均は「各選手の項目ごとの最新値」の平均（2026-12-01 本人指示で変更）。
     2026-11-23 時点では「各選手のいちばん新しい測定記録」の値で平均していたため、
     最新回に体重だけ入力した選手は、他の項目の平均から漏れていた。
     項目ごとに、その項目の最新値がある選手だけで平均する */
  const cur = [...latestByMember.values()];

  /* 睡眠・疲労感・体の痛みは測定記録から分離し（2026-11-17）、各選手の最新の
     コンディショニング記録（日々の記録）から出す。log_date 昇順で走査し、
     最後に残ったものがその選手の最新のコンディショニング記録になる */
  const condRes = await env.DB.prepare("SELECT * FROM conditioning_logs WHERE team_id = ? ORDER BY log_date ASC, id ASC").bind(team.id).all();
  const latestCondByMember = new Map();
  const condLogsByMember = new Map();
  for (const l of condRes.results || []) {
    const mid = Number(l.member_id);
    latestCondByMember.set(mid, l);
    if (!condLogsByMember.has(mid)) condLogsByMember.set(mid, []);
    condLogsByMember.get(mid).push(l);
  }
  const condLatestList = [...latestCondByMember.values()];
  /* 直近5件（条件Bの判定用）。昇順に集めた配列の末尾5件が直近分になる */
  const recentCondByMember = new Map();
  for (const [mid, arr] of condLogsByMember) recentCondByMember.set(mid, arr.slice(-5));

  /* コンディショニングのアラート判定（2026-11-17 ユーザー決定で追加。指導者一覧だけに出し、
     選手本人の個人ページには出さない）。いずれかの条件に当たればアラートとして扱う
     （名前の横に⚠を出し、「注意したい選手 ○名」に数える）：
     ・条件A：最新の記録で、疲労感と体の痛みの平均が8を超える（両方入力されている場合のみ判定）
     ・条件B：直近5件の疲労感・体の痛みの値をすべて合わせた平均が8を超える
     ・条件C：最新の記録で、疲労感か体の痛みのどちらか一方が9を超える（片方だけの入力でも判定）
     ・睡眠時間が6時間未満（従来どおり）
     セルの赤系の色付けは、最新の記録が条件A・Cに当たる場合に該当セルへ付ける
     （条件Aなら疲労感・体の痛みの両方、条件Cなら9を超えた側。条件Bのみ該当の場合は
     色付けはせず、⚠と人数だけに反映する）。
     旧条件（疲労感＋体の痛みの合計9以上）は、2026-11-23 の10段階化にあわせて廃止した。
     未入力の項目は判定対象にしない */
  const condFlags = (cl, recentLogs) => {
    if (!cl) return { alert: false, sleepAlert: false, fatigueAlert: false, painAlert: false };
    const f = num(cl.fatigue), p = num(cl.pain), s = num(cl.sleep_hours);
    const condA = f !== null && p !== null && (f + p) / 2 > 8;
    const fOver = f !== null && f > 9;
    const pOver = p !== null && p > 9;
    let condB = false;
    const vals = [];
    for (const l of recentLogs || []) {
      const lf = num(l.fatigue), lp = num(l.pain);
      if (lf !== null) vals.push(lf);
      if (lp !== null) vals.push(lp);
    }
    if (vals.length) condB = vals.reduce((a, b) => a + b, 0) / vals.length > 8;
    const sleepAlert = s !== null && s < 6;
    return {
      alert: condA || condB || fOver || pOver || sleepAlert,
      sleepAlert,
      fatigueAlert: condA || fOver,
      painAlert: condA || pOver,
    };
  };
  let attentionCount = 0;
  for (const m of members) {
    const mid = Number(m.id);
    if (condFlags(latestCondByMember.get(mid), recentCondByMember.get(mid)).alert) attentionCount++;
  }

  /* 顔写真の有無（選手一覧のサムネイル用。2026-12-03 追加） */
  const photoMap = await profilePhotoMap(env, team.id);

  /* 選手一覧の表示順は本人の名簿順にする（2026-12-03 本人が名簿を送付し確認・
     了承済み。従来のあいうえお順から置き換え）。
     並べ替えはこの画面の一覧表示と名前検索の候補だけに適用し、チーム平均の計算や
     CSV等の並びは従来どおり（sort → id）にする */
  const listMembers = sortMembersByRosterOrder(members);

  /* ===== 選手一覧リスト（主役）：1人1行で、その選手の項目ごとの最新値を並べる ===== */
  let body = notice ? `<div class="ok">${esc(notice)}</div>` : "";
  body += `<h2>選手一覧（最新の測定値）</h2>`;
  if (!members.length) {
    body += `<div class="card"><p style="font-size:14px;">まだ登録した選手はいません。</p></div>`;
  } else {
    const pinCell = (m) => hasCustomPin(m)
      ? `<b>${esc(m.pw_plain || "")}</b>`
      : `<span class="rec-meta">電話番号がパスワード</span>`;
    const rows = listMembers.map((m) => {
      const mid = Number(m.id);
      const r = latestByMember.get(mid);
      const cl = latestCondByMember.get(mid);
      const fl = condFlags(cl, recentCondByMember.get(mid));
      const nameCell = `${faceThumbHtml(team, m, photoMap.has(mid))}<a class="coach-name" href="/t/${esc(team.slug)}/member/${m.id}">${esc(m.name)}</a>${fl.alert ? `<span class="alert-mark" title="コンディショニングに注意が必要な状態です"> ⚠</span>` : ""}${gradeOf(m) !== null ? `<span class="rec-meta">${gradeOf(m)}年</span>` : ""}`;
      /* 測定値の入力・選手情報の編集・選手の削除への入り口（測定入力は
         2026-12-03 本人確認・了承済みで追加、編集・削除は同日本人指示で追加）。
         実際の可否はルート側で hasCoachAccess により再ガードする */
      const opsLinks = `<div style="margin-top:3px;font-size:12px;"><a href="/t/${esc(team.slug)}/member/${m.id}/coach-new">測定を入力</a>　<a href="/t/${esc(team.slug)}/member/${m.id}/coach-profile">選手情報を編集</a>　<a href="/t/${esc(team.slug)}/member/${m.id}/coach-delete" style="color:#B3261E;">削除</a></div>`;
      const sleepCell = `<td${fl.sleepAlert ? ` class="cell-alert"` : ""}>${cl ? fmt1(cl.sleep_hours) : "—"}</td>`;
      const fatigueCell = `<td${fl.fatigueAlert ? ` class="cell-alert"` : ""}>${cl ? fmtFatigue(cl.fatigue) : "—"}</td>`;
      const painCell = `<td${fl.painAlert ? ` class="cell-alert"` : ""}>${cl ? fmtFatigue(cl.pain) : "—"}</td>`;
      if (!r) {
        return `<tr><td>${nameCell}<span class="rec-meta not-yet">未入力</span>${opsLinks}</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>${sleepCell}${fatigueCell}${painCell}<td>${pinCell(m)}</td></tr>`;
      }
      /* 測定値は項目ごとの最新値で出す（2026-12-01 本人指示。ダッシュボードと統一）。
         値の出どころが最新の回ではない項目には、ダッシュボードと同じ形で
         その回の日付を小さく添える */
      const items = itemsByMember.get(mid);
      const itemCell = (it) => {
        if (!it || it.val === null) return `<td>—</td>`;
        const note = it.rec && Number(it.rec.id) !== Number(r.id)
          ? `<div style="font-size:10.5px;color:#5D5D68;margin-top:2px;">${fmtDateR(it.rec.created_at)}の測定</div>` : "";
        return `<td>${fmt1(it.val)}${note}</td>`;
      };
      return `<tr><td>${nameCell}<span class="rec-meta">全${countByMember.get(mid)}回／最新 ${fmtMD(r.created_at)}</span>${opsLinks}</td>${itemCell(items && items.height)}${itemCell(items && items.weight)}${itemCell(items && items.muscle)}${itemCell(items && items.fat_pct)}${itemCell(items && items.ffm)}${itemCell(items && items.smr_pct)}${itemCell(items && items.ffmi)}${sleepCell}${fatigueCell}${painCell}<td>${pinCell(m)}</td></tr>`;
    }).join("");
    /* チーム平均の睡眠・疲労感・体の痛みは、最新のコンディショニング記録がある選手だけで計算する */
    /* 測定値の平均は、各選手の項目ごとの最新値の平均（その項目の最新値がある選手だけで平均する）。
       除脂肪量の平均も、各選手の「体重と体脂肪率がそろった最新の回」から計算した除脂肪量の平均 */
    const avgItemText = (key) => {
      const vals = members.map((m) => { const it = itemsByMember.get(Number(m.id)); return it ? it[key].val : null; }).filter((v) => v !== null);
      return vals.length ? (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1) : "—";
    };
    /* 選手一覧の見出し行。先頭の見出しと、チーム平均の直上に繰り返す見出しで共用し、
       文言・並び・列幅が必ず一致するようにする（繰り返しは 2026-12-03 本人指示：
       一覧の下部まで来ると、どの列がどの項目か分からなくなるため） */
    const listHeadRow = (cls) => `<tr${cls ? ` class="${cls}"` : ""}><th>選手</th><th>身長</th><th>体重</th><th>筋肉量</th><th>体脂肪率</th><th>除脂肪量</th><th>骨格筋率</th><th>FFMI</th><th>睡眠</th><th>疲労感</th><th>体の痛み</th><th>パスワード</th></tr>`;
    const avgHeadRowHtml = cur.length ? listHeadRow("avg-head") : "";
    const avgRowHtml = cur.length ? `<tr class="avg-row"><td>チーム平均<span class="rec-meta">各選手の項目ごとの最新値の平均</span></td><td>${avgItemText("height")}</td><td>${avgItemText("weight")}</td><td>${avgItemText("muscle")}</td><td>${avgItemText("fat_pct")}</td><td>${avgItemText("ffm")}</td><td>${avgItemText("smr_pct")}</td><td>${avgItemText("ffmi")}</td><td>${avgText(condLatestList, "sleep_hours")}</td><td>${avgText(condLatestList, "fatigue")}</td><td>${avgText(condLatestList, "pain")}</td><td>—</td></tr>` : "";
    /* 名前検索（2026-12-03 本人確認・了承済み）：名前（の一部）を入力すると自チームの
       候補選手が出て、選ぶとその選手のページ（指導者ビュー）へ行ける。候補は一覧と
       同じ名簿順。検索はこの画面の中で完結させ（追加の通信なし）、対象は
       自チームの選手だけにする。名前は利用者が入力した文字列のため、候補データを
       JSON で埋め込む際に < や行区切り文字をエスケープして script を壊さないようにする */
    const searchJson = JSON.stringify(listMembers.map((m) => ({
      name: String(m.name || ""),
      label: String(m.name || "") + (gradeOf(m) !== null ? `（${gradeOf(m)}年）` : ""),
      url: `/t/${team.slug}/member/${m.id}`,
    }))).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const searchHtml = `
      <div class="member-search">
        <label for="member-search-input">選手を名前で探す</label>
        <input type="text" id="member-search-input" placeholder="名前（の一部）を入力すると候補が出ます" autocomplete="off">
        <div id="member-search-results" class="member-search-results"></div>
      </div>
      <script>
      (function () {
        var MEMBERS = ${searchJson};
        var input = document.getElementById("member-search-input");
        var box = document.getElementById("member-search-results");
        if (!input || !box) return;
        var norm = function (s) {
          return String(s || "").replace(/[ァ-ヶ]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0x60); }).replace(/\s+/g, "");
        };
        var render = function () {
          var q = norm(input.value);
          box.innerHTML = "";
          if (!q) return;
          var hits = MEMBERS.filter(function (m) { return norm(m.name).indexOf(q) !== -1; }).slice(0, 10);
          if (!hits.length) {
            var p = document.createElement("p");
            p.className = "note";
            p.textContent = "「" + input.value.trim() + "」に合う選手が見つかりませんでした";
            box.appendChild(p);
            return;
          }
          hits.forEach(function (m) {
            var a = document.createElement("a");
            a.className = "member-search-hit";
            a.href = m.url;
            a.textContent = m.label;
            box.appendChild(a);
          });
        };
        input.addEventListener("input", render);
      })();
      </script>`;
    body += `
    <div class="card" style="padding:14px;">
      ${searchHtml}
      <p class="note" style="margin:0 0 10px;">選手の名前を選ぶと、その選手の個人ページを、選手本人に見えている内容のままで見られます。</p>
      ${infoDetails("指導者画面の使い方", `<p style="font-size:13.5px;margin-top:8px;">個人ページでは、測定結果・前回比・推移グラフ・目標履歴が見られます。測定値の入力、選手情報の編集、選手の削除は、名前の下のリンクから行えます。すでに入っている測定記録の編集は、選手の個人ページから行えます。</p>
        <p style="font-size:13.5px;margin-top:4px;">名前で探すときは、上の検索欄に名前（の一部）を入れてください。</p>`)}
      <div style="margin-top:10px;"></div>
      ${attentionCount ? `<p class="attention-line">⚠ 注意したい選手 ${attentionCount}名（疲労感・体の痛みが高い、または睡眠が短い選手がいます）</p>` : ""}
      <div class="tbl-scroll">
        <table class="coach-list">
          ${listHeadRow("")}
          ${rows}
          ${avgHeadRowHtml}
          ${avgRowHtml}
        </table>
      </div>
      ${infoDetails("表の見方", `<p style="font-size:13.5px;margin-top:8px;">単位：身長は cm、体重・筋肉量・除脂肪量は kg、体脂肪率・骨格筋率は %、睡眠は時間、疲労感・体の痛みは1〜10（数字が大きいほど疲れ・痛みが強い）です。除脂肪量は、体重と体脂肪率から自動で計算した値です。</p>
        <p style="font-size:13.5px;margin-top:4px;">測定値は、各選手の項目ごとの最新値（値が入っている直近の測定記録の値）です。いちばん新しい回の値ではない項目には、その回の日付を小さく添えています。睡眠・疲労感・体の痛みは、各選手の最新のコンディショニング記録（日々の記録）です。${cur.length ? `チーム平均は各選手の項目ごとの最新値の平均で、睡眠・疲労感・体の痛みの平均は、最新のコンディショニング記録がある選手だけを対象にしています。` : ""}表は横にスクロールできます。</p>
        <p style="font-size:13.5px;margin-top:4px;">名前の横の「⚠」は、次のどれかに当たる選手です：最新の記録で疲労感と体の痛みの平均が8を超えた／どちらか一方が9を超えた／直近5件の疲労感・体の痛みの平均が8を超えた／睡眠時間が6時間未満。最新の記録が条件に当たる場合は、該当する欄が赤くなります。</p>
        <p style="font-size:13.5px;margin-top:4px;">「パスワード」の列は指導者だけに表示されます。「自分の好きな数字」を設定した選手はその数字が、設定していない選手は「電話番号がパスワード」と出ます。本人がパスワードを忘れたときは、この数字を本人に伝えてください。</p>`)}
    </div>`;
  }

  /* 摂取カロリー一覧への入口（2026-12-03 本人確認・了承済みで追加。神戸国際の指導者
     からの要望）。コンディショニング・測定記録とは別枠として、独立したセクションで
     出す。中身は専用ページ（/coach/meals）で、日付を選ぶと、その日の全選手の
     1日の合計摂取カロリーだけを一覧で確認できる（食事記録の内容は指導者画面には
     出さない。指導者の要望は「合計の摂取カロリーだけ」のため） */
  body += `
  <h2>摂取カロリー一覧</h2>
  <div class="card">
    <p style="font-size:14px;">日付を選ぶと、その日の全選手の1日の合計摂取カロリーを一覧で確認できます。</p>
    <p style="margin-top:10px;"><a class="btn orange" href="/t/${esc(team.slug)}/coach/meals">摂取カロリー一覧を見る</a></p>
  </div>`;

  /* 全員へのコメント（一斉送信。2026-11-29 本人指示で追加）。
     フォームは指導者セッションで見ているときだけ出す（管理者は閲覧のみで、書き込みは
     個別コメントと同じく指導者セッションだけ。送信可否はルート側でも再ガードする）。
     送信すると選手ごとに通常の coach_comments を1行ずつ作るため、個人ページの表示
     （最新の帯・履歴）は個別コメントとまったく同じになる */
  if (opts.canBroadcast && members.length) {
    body += `
  <h2>全員へのコメント（一斉送信）</h2>
  <div class="card">
    <p style="font-size:14px;">チームの選手全員（${members.length}名）に、同じコメントを一斉に送れます。送ったコメントは、各選手の個人ページに通常の指導者コメントとして表示されます。</p>
    ${opts.broadcastError ? `<div class="error" style="margin-top:10px;">${esc(opts.broadcastError)}</div>` : ""}
    <form method="POST" action="/t/${esc(team.slug)}/coach/broadcast-comment" onsubmit="return confirm('選手全員（${members.length}名）にこのコメントを送信します。よろしいですか？');" style="margin-top:10px;">
      <label>全員へのコメント</label>
      <textarea name="body" rows="3" required maxlength="500" placeholder="例：今週の測定、おつかれさまでした。次回までによく寝て、朝ごはんをしっかり食べましょう">${esc(opts.broadcastBody || "")}</textarea>
      <p class="note">500文字まで。送信すると全員の個人ページにすぐ表示されます（あとから直すときは、各選手の個人ページで編集・削除できます）。</p>
      <button class="btn orange" type="submit">全員に送信する</button>
    </form>
  </div>`;
  }

  /* 「第N回測定後のまとめ」カード（入力進捗・各選手の目標）は、選手一覧リスト化に伴い廃止した
     （2026-11-09 ユーザー指示「リスト化したからここはなくていい」）。目標は個人ページ側で従来どおり見られる */

  /* チーム共通の追加の測定項目の管理（2026-11-27 本人指示）。追加・編集・削除は
     指導者セッションでのみ行える（出口側のルートでも hasCoachAccess で再ガードする）。
     選手一覧の表には列を足さない（横幅の都合。値は個人ページの推移表・グラフと
     全記録CSVで確認できる） */
  const measureItems = await teamMeasureItems(env, team.id);
  body += `
  <h2>追加の測定項目（チーム共通）</h2>
  <div class="card">
    <p style="font-size:14px;">固定の項目（身長・体重・筋肉量・体脂肪率・骨格筋率・FFMI）のほかに、このチーム全員で使う測定項目を追加できます。</p>
    ${infoDetails("追加した項目の出る場所", `<p style="font-size:13.5px;margin-top:8px;">追加した項目は、選手の測定入力フォームと、個人ページの推移表・グラフ、全記録CSVに出ます。</p>`)}
    ${measureItems.length ? `<table class="left" style="margin-top:10px;"><tr><th>項目名</th><th>単位</th><th>操作</th></tr>${measureItems.map((it) => `<tr><td>${esc(it.name)}</td><td>${esc(it.unit || "—")}</td><td style="white-space:nowrap;"><a href="/t/${esc(team.slug)}/measure-item/${it.id}/edit">編集</a>　<form method="POST" action="/t/${esc(team.slug)}/measure-item/${it.id}/delete" onsubmit="return confirm('この項目を削除しますか？この項目の記録値もすべて削除され、元に戻せません。');" style="display:inline;"><button type="submit" style="background:none;border:none;color:#B3261E;font:inherit;font-size:13px;cursor:pointer;padding:0;">削除</button></form></td></tr>`).join("")}</table>` : `<p style="font-size:14px;margin-top:8px;">追加の項目はまだありません。</p>`}
    <p style="margin-top:10px;"><a class="btn orange" href="/t/${esc(team.slug)}/measure-item/new">項目を追加する</a></p>
    <p class="note">項目を削除すると、その項目の記録値もすべて削除されます（元に戻せません）。項目名・単位の変更では、記録値はそのまま残ります。</p>
  </div>`;

  /* CSVダウンロード（自チーム分のみ。出口側のルートでも hasCoachAccess で再ガードする） */
  body += `
  <h2>記録のダウンロード（CSV）</h2>
  <div class="card">
    <p style="font-size:14px;">このチームの記録を CSV でダウンロードできます。パソコンの Excel などでそのまま開けます。</p>
    <p><a class="btn orange" href="/t/${esc(team.slug)}/export-latest.csv">最新の一覧をCSVでダウンロード</a></p>
    <p style="margin-top:10px;"><a class="btn orange" href="/t/${esc(team.slug)}/export-all.csv">全記録をCSVでダウンロード</a></p>
    <p style="margin-top:10px;"><a class="btn orange" href="/t/${esc(team.slug)}/export-conditioning.csv">コンディショニング記録をCSVでダウンロード</a></p>
    ${infoDetails("CSVの内容", `<p style="font-size:13.5px;margin-top:8px;">「最新の一覧」は選手1人＝1行で、その選手の最新の測定値です。「全記録」は1回の記録＝1行で、目標・振り返り・のびしろメモと、追加の測定項目の値も含みます。「コンディショニング記録」は、日々のコンディショニング記録（睡眠時間・疲労感・体の痛み）を1件＝1行で出したものです。</p>
        <p style="font-size:13.5px;margin-top:4px;">ダウンロードできるのは、このチームの指導者（と運営）だけです。</p>`)}
  </div>
  <form method="POST" action="/t/${esc(team.slug)}/coach-logout" style="margin-top:20px;"><button class="btn" type="submit" style="background:#fff;color:#2B2622;border:1px solid var(--line);">指導者ログインをログアウト</button></form>`;
  return layout({ title: "指導者画面", headerSub: `${team.name}｜指導者画面`, body, badge: teamBadge(team) });
}

/* 指導者画面の「摂取カロリー一覧」（2026-12-03 本人確認・了承済み。当初は食事記録の
   テキストも含む「食事記録一覧」として作ったが、指導者の要望は「合計の摂取カロリー
   だけ」で食事記録の内容は指導者画面には不要、と本人から訂正があり、確認のうえ
   カロリーだけの表示に直した）。コンディショニング・測定記録とは別枠の専用ページで、
   上で日付を選ぶ（初期表示は当日）と、その日の全選手の「1日の合計摂取カロリー」
   だけが、名簿順のリストでそのままスクロールして見られる（選手を選んで開く必要は
   ない）。カロリー未入力の選手は「未入力」と分かる表示にする。食事記録（区分・メモ・
   写真）はこの一覧には一切出さない。見られるのは自チームの選手だけで、ルート側で
   hasCoachAccess を必須にする */
async function coachMealsPage(env, team, dateParam) {
  const rawDate = String(dateParam || "").trim();
  const date = validLogDate(rawDate) ? rawDate : todayJst();
  const membersRes = await env.DB.prepare("SELECT * FROM members WHERE team_id = ? AND COALESCE(active, 1) = 1 ORDER BY sort ASC, id ASC").bind(team.id).all();
  const members = sortMembersByRosterOrder(membersRes.results || []);
  let body = `<p style="margin-bottom:12px;"><a href="/t/${esc(team.slug)}/coach">← 指導者画面（選手一覧・まとめ）に戻る</a></p>`;
  body += `<h2>摂取カロリー一覧</h2>`;
  if (!members.length) {
    body += `<div class="card"><p style="font-size:14px;">まだ登録した選手はいません。</p></div>`;
    return layout({ title: "摂取カロリー一覧", headerSub: `${team.name}｜指導者画面`, body, badge: teamBadge(team) });
  }
  const calRes = await env.DB.prepare("SELECT member_id, calories FROM meal_calories WHERE team_id = ? AND log_date = ?").bind(team.id, date).all();
  const calByMember = new Map();
  for (const r of calRes.results || []) calByMember.set(Number(r.member_id), Number(r.calories));
  const base = `/t/${esc(team.slug)}/coach/meals`;
  const prevDate = addDaysStr(date, -1);
  const nextDate = addDaysStr(date, 1);
  const today = todayJst();
  const wd = WEEKDAY_JA[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const memberBlocks = members.map((m) => {
    const mid = Number(m.id);
    const calText = calByMember.has(mid) ? `${calByMember.get(mid).toLocaleString("ja-JP")} kcal` : null;
    return `<div style="margin-top:12px;padding-top:10px;border-top:2px solid #E3E3EC;display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;">
      <div style="font-weight:800;font-size:15.5px;">${esc(m.name)}${gradeOf(m) !== null ? `（${gradeOf(m)}年）` : ""}</div>
      <div style="font-size:15px;">${calText ? `<b>${calText}</b>` : `<span style="color:var(--muted,#767684);">未入力</span>`}</div>
    </div>`;
  }).join("");
  body += `
  <div class="card">
    <p class="note" style="margin:0 0 10px;">日付を選ぶと、その日の全選手の1日の合計摂取カロリーが一覧で見られます。</p>
    <form method="GET" action="${base}" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <input type="date" name="date" value="${esc(date)}" required style="font-size:15px;padding:6px 8px;">
      <button class="btn orange" type="submit">この日のカロリーを見る</button>
    </form>
    <p style="margin-top:10px;font-size:14px;"><a href="${base}?date=${prevDate}">← 前の日</a>　<a href="${base}?date=${nextDate}">次の日 →</a>${date !== today ? `　<a href="${base}">今日に戻る</a>` : ""}</p>
    <h3 style="margin-top:16px;">${fmtLogDate(date)}（${wd}）の合計摂取カロリー</h3>
    ${memberBlocks}
  </div>`;
  return layout({ title: "摂取カロリー一覧", headerSub: `${team.name}｜指導者画面`, body, badge: teamBadge(team) });
}

/* ===== 指導者向けCSVダウンロード（自チーム分のみ。ルート側で hasCoachAccess を必須にする） =====
   どちらも Excel でそのまま開けるよう UTF-8 BOM 付き・CRLF・全セルクォートで出す */
function csvCell(v) {
  return `"${String(v ?? "").replaceAll('"', '""')}"`;
}
function csvDownload(lines, team, kindJa, kindEn) {
  const date = todayJst().replaceAll("-", "");
  const jaName = encodeURIComponent(`のびしろノート_${team.name}_${kindJa}_${date}.csv`);
  return new Response("﻿" + lines.join("\r\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="nobishiro-${team.slug}-${kindEn}-${date}.csv"; filename*=UTF-8''${jaName}`,
    },
  });
}

/* 最新の一覧：選手1人＝1行（その選手の項目ごとの最新値）。記録がない選手も行を出し、値の欄は空にする */
async function coachExportLatestCsv(env, team) {
  const membersRes = await env.DB.prepare("SELECT * FROM members WHERE team_id = ? AND COALESCE(active, 1) = 1 ORDER BY sort ASC, id ASC").bind(team.id).all();
  const members = membersRes.results || [];
  const recsRes = await env.DB.prepare("SELECT * FROM records WHERE team_id = ? ORDER BY round ASC, id ASC").bind(team.id).all();
  const allRecs = recsRes.results || [];
  const latestByMember = new Map();
  const countByMember = new Map();
  for (const r of allRecs) {
    const mid = Number(r.member_id);
    countByMember.set(mid, (countByMember.get(mid) || 0) + 1);
    latestByMember.set(mid, r);
  }
  const itemsByMember = itemLatestByMember(allRecs);
  /* 学年の列（2026-12-03 本人指示で追加）：未設定の選手は空欄にする */
  const gradeCell = (m) => (gradeOf(m) !== null ? gradeOf(m) : "");
  const head = ["選手名", "学年", "記録回数", "最新の記録日", "身長（cm）", "体重（kg）", "筋肉量（kg）", "体脂肪率（%）", "除脂肪量（kg）", "骨格筋率（%）", "FFMI"];
  const lines = [head.map(csvCell).join(",")];
  for (const m of members) {
    const mid = Number(m.id);
    const r = latestByMember.get(mid);
    if (!r) {
      lines.push([m.name, gradeCell(m), 0, "", "", "", "", "", "", "", ""].map(csvCell).join(","));
    } else {
      /* 値は項目ごとの最新値（2026-12-01 本人指示。ダッシュボード・指導者一覧と統一）。
         列構成は変えず、「最新の記録日」は最新回そのものの日付のままにする
         （項目ごとの日付列は足さない）。値は出どころの記録の生値を出す。
         除脂肪量は、体重と体脂肪率がそろった最新の回からの自動計算（小数第1位まで）。
         計算できない場合は空欄 */
      const items = itemsByMember.get(mid);
      const raw = (key) => { const it = items && items[key]; return it && it.rec ? (it.rec[key] ?? "") : ""; };
      const ffm = items ? items.ffm.val : null;
      lines.push([m.name, gradeCell(m), countByMember.get(mid) || 0, fmtDate(r.created_at), raw("height"), raw("weight"), raw("muscle"), raw("fat_pct"), ffm === null ? "" : Math.round(ffm * 10) / 10, raw("smr_pct"), raw("ffmi")].map(csvCell).join(","));
    }
  }
  return csvDownload(lines, team, "最新一覧", "latest");
}

/* 全記録：1回の記録＝1行（目標・振り返り・のびしろメモを含む） */
async function coachExportAllCsv(env, team) {
  const res = await env.DB.prepare(
    `SELECT r.id, r.round, m.name, m.grade AS member_grade, r.weight, r.muscle, r.fat_pct, r.smr_pct, r.ffmi, r.height, r.prev_rating, r.prev_effort,
            r.body_goal_type, r.body_goal_value, r.action_goals, r.action_free, r.aspiration, r.lecture_note, r.created_at
     FROM records r JOIN members m ON m.id = r.member_id
     WHERE r.team_id = ? AND COALESCE(m.active, 1) = 1 ORDER BY m.sort ASC, m.id ASC, r.round ASC`
  ).bind(team.id).all();
  const rows = res.results || [];
  /* チーム共通の追加項目は、末尾に列を足す（既存の列の並びは変えない。2026-11-27） */
  const measureItems = await teamMeasureItems(env, team.id);
  const valuesMap = await teamRecordValuesMap(env, team.id);
  const head = ["選手名", "学年", "回", "日付", "身長（cm）", "体重（kg）", "筋肉量（kg）", "体脂肪率（%）", "除脂肪量（kg）", "骨格筋率（%）", "FFMI", "前回目標の達成度", "振り返り（工夫したこと）", "目標", "達成したらどうなりたいか", "のびしろメモ",
    ...measureItems.map((it) => it.unit ? `${it.name}（${it.unit}）` : it.name)];
  const lines = [head.map(csvCell).join(",")];
  for (const r of rows) {
    /* 目標は1列に統合（2026-11-17）。過去データは身体・行動をつないで出力する */
    const goal = goalCombinedText(r);
    const rating = r.prev_rating ? `${r.prev_rating}（${RATING_LABELS[r.prev_rating] || ""}）` : "";
    /* 除脂肪量は体重・体脂肪率からの自動計算（小数第1位まで）。計算できない場合は空欄 */
    const ffm = ffmOf(r);
    const vm = valuesMap.get(Number(r.id));
    /* 学年（2026-12-03 追加）：未設定の選手は空欄にする */
    const gv = gradeOf({ grade: r.member_grade });
    lines.push([
      r.name, gv !== null ? gv : "", r.round, fmtDate(r.created_at), r.height, r.weight, r.muscle, r.fat_pct, ffm === null ? "" : Math.round(ffm * 10) / 10, r.smr_pct, r.ffmi,
      rating, r.prev_effort, goal, r.aspiration, r.lecture_note,
      ...measureItems.map((it) => (vm && vm.has(Number(it.id)) ? vm.get(Number(it.id)) : "")),
    ].map(csvCell).join(","));
  }
  return csvDownload(lines, team, "全記録", "all");
}

/* コンディショニング記録：1件＝1行（選手名／日付／睡眠時間／疲労感／体の痛み／痛い部位・メモ）。
   日々の記録は測定記録のCSVから分離し、こちらで出す（2026-11-17 一本化）。
   痛い部位・メモの列は 2026-11-23 に追加（過去の記録は空欄で出る） */
async function coachExportConditioningCsv(env, team) {
  const res = await env.DB.prepare(
    `SELECT c.log_date, c.sleep_hours, c.fatigue, c.pain, c.pain_note, m.name, m.grade AS member_grade
     FROM conditioning_logs c JOIN members m ON m.id = c.member_id
     WHERE c.team_id = ? AND COALESCE(m.active, 1) = 1 ORDER BY m.sort ASC, m.id ASC, c.log_date ASC, c.id ASC`
  ).bind(team.id).all();
  const rows = res.results || [];
  const head = ["選手名", "学年", "日付", "睡眠時間（時間）", "疲労感（1〜10）", "体の痛み（1〜10）", "痛い部位・メモ"];
  const lines = [head.map(csvCell).join(",")];
  for (const r of rows) {
    /* 学年（2026-12-03 追加）：未設定の選手は空欄にする */
    const gv = gradeOf({ grade: r.member_grade });
    lines.push([r.name, gv !== null ? gv : "", fmtLogDate(r.log_date), r.sleep_hours ?? "", r.fatigue ?? "", r.pain ?? "", r.pain_note ?? ""].map(csvCell).join(","));
  }
  return csvDownload(lines, team, "コンディショニング記録", "conditioning");
}

async function handleTeam(env, request, url, path, ctx) {
  const method = request.method;
  const m = path.match(/^\/t\/([a-z0-9-]+)(\/.*)?$/);
  if (!m) return html("Not found", 404);
  const team = await getTeamBySlug(env, m[1]);
  if (!team) return html("Not found", 404);
  const rest = m[2] || "";

  /* チームコードで入室（ID = チームコード） */
  if (rest === "/enter" && method === "POST") {
    const f = await readForm(request);
    const codeHash = await sha256Hex(String(f.code || ""));
    if (codeHash !== team.code_hash) return html(teamCodePage(team, "チームコードが違います。"), 401);
    const token = await createSession(env, "team", team.id);
    return redirect(`/t/${team.slug}`, { "Set-Cookie": setCookie(TEAM_COOKIE, token) });
  }

  /* 選手セッションのログアウト（ログアウト後はサイトのトップページに戻る） */
  if (rest === "/member-logout" && method === "POST") {
    const token = parseCookies(request)[MEMBER_COOKIE];
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
    return redirect("/", { "Set-Cookie": clearCookieHeader(MEMBER_COOKIE) });
  }

  /* 指導者ログイン（チームコード＋指導者コードの両方が必須。どちらが違うかは判別できないエラーにする） */
  if (rest === "/coach-login") {
    if (method === "GET") {
      /* 入室できる状態でも自動で指導者画面へ飛ばさない（コード入力を試せなくなるため）。案内画面を出す */
      if (await hasCoachAccess(env, request, team)) {
        return html(coachAlreadyInPage(team, await isAdmin(env, request)));
      }
      return html(coachLoginPage(team));
    }
    if (method === "POST") {
      const f = await readForm(request);
      if (!team.coach_code_hash) {
        return html(coachLoginPage(team, "このチームには指導者コードが設定されていません。運営にお知らせください。"), 400);
      }
      const teamHash = await sha256Hex(String(f.code || ""));
      const coachHash = await sha256Hex(String(f.coach_code || ""));
      if (teamHash !== team.code_hash || coachHash !== team.coach_code_hash) {
        return html(coachLoginPage(team, "コードが違います。チームコードと指導者コードを確認してください。"), 401);
      }
      const token = await createSession(env, "coach", team.id);
      return redirect(`/t/${team.slug}/coach`, { "Set-Cookie": setCookie(COACH_COOKIE, token) });
    }
  }

  /* 指導者ログイン画面へ戻るためのログアウト（案内画面のボタン用）:
     指導者セッションと、あれば管理者セッションも解除し、コード入力フォームを表示できる状態にしてログイン画面へ戻す */
  if (rest === "/coach-login-reset" && method === "POST") {
    const cookies = parseCookies(request);
    const clears = [];
    if (cookies[COACH_COOKIE]) {
      await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(cookies[COACH_COOKIE]).run();
      clears.push(clearCookieHeader(COACH_COOKIE));
    }
    if (cookies[ADMIN_COOKIE]) {
      await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(cookies[ADMIN_COOKIE]).run();
      clears.push(clearCookieHeader(ADMIN_COOKIE));
    }
    return redirectWithCookies(`/t/${team.slug}/coach-login`, clears);
  }

  /* 指導者セッションのログアウト（ログアウト後はサイトのトップページに戻る。
     なお「ログアウトして、コード入力の画面にする」(coach-login-reset) は従来どおりログイン画面へ戻す） */
  if (rest === "/coach-logout" && method === "POST") {
    const token = parseCookies(request)[COACH_COOKIE];
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
    return redirect("/", { "Set-Cookie": clearCookieHeader(COACH_COOKIE) });
  }

  const adminFlag = await isAdmin(env, request);
  const teamSess = await getSession(env, request, TEAM_COOKIE, "team");
  const hasTeam = adminFlag || !!(teamSess && Number(teamSess.team_id) === Number(team.id));
  const memSess = await getMemberSession(env, request);
  const ownMemberId = memSess && Number(memSess.team_id) === Number(team.id) ? Number(memSess.member_id) : null;

  const requireTeam = () => {
    if (hasTeam) return null;
    if (method === "GET") return html(teamCodePage(team));
    return redirect(`/t/${team.slug}`);
  };

  /* チームトップ（ログイン・登録への導線。登録済み選手の名前一覧は出さない） */
  if (rest === "" && method === "GET") {
    if (!hasTeam && !ownMemberId) return html(teamCodePage(team));
    return html(await teamTopPage(env, team, url.searchParams.get("msg") || "", ownMemberId));
  }

  /* 個人登録（自己登録）: チームコード入室後に本人が行う */
  if (rest === "/register") {
    const guard = requireTeam();
    if (guard) return guard;
    if (method === "GET") return html(registerPage(team));
    if (method === "POST") {
      const f = await readForm(request);
      const name = String(f.name || "").trim();
      const phone = normalizePhone(f.phone || "");
      const phoneConfirm = normalizePhone(f.phone_confirm || "");
      if (!name) return html(registerPage(team, "名前を入力してください。"), 400);
      if (!isValidPhone(phone)) return html(registerPage(team, "電話番号の形式が正しくありません（10〜11桁の数字で入力してください）。"), 400);
      if (phone !== phoneConfirm) return html(registerPage(team, "確認用の電話番号が一致しません。"), 400);
      /* プロフィール（生年月日・性別）は必須。目安の摂取カロリー（基礎代謝方式）の計算に使う */
      const birthdate = String(f.birthdate || "").trim();
      const sex = String(f.sex || "");
      if (!isValidBirthdate(birthdate)) return html(registerPage(team, "生年月日を正しく入力してください。"), 400);
      if (sex !== "male" && sex !== "female") return html(registerPage(team, "性別を選んでください。"), 400);
      /* 競技は任意項目：SPORT_PALS のキーでなければ未保存（空）として扱う。
         保存されれば、その競技の標準PALで目安の摂取カロリーを計算する */
      const pickedSport = SPORT_PALS.find((s) => s.key === String(f.sport || ""));
      const sport = pickedSport ? pickedSport.key : "";
      /* 学年は任意項目（2026-12-03 追加）：1〜3年のときだけ保存し、それ以外は未設定（NULL） */
      const grade = gradeFromInput(f.grade);
      const dup = await env.DB.prepare("SELECT id FROM members WHERE team_id = ? AND name = ?").bind(team.id, name).first();
      if (dup) return html(registerPage(team, "その名前はすでに登録されています。登録済みの方は、電話番号でログインしてください。分からない場合は運営にお知らせください。"), 400);
      /* パスワードの決め方：phone＝電話番号がパスワード（従来型）／custom＝自分の好きな数字（数字のみ4〜12桁） */
      const pwMode = String(f.pw_mode || "phone") === "custom" ? "custom" : "phone";
      let pwSalt = "", pwHash = "", pwPlain = "";
      if (pwMode === "custom") {
        const pin = normalizePin(f.custom_pw || "");
        const pinConfirm = normalizePin(f.custom_pw_confirm || "");
        if (!isValidPin(pin)) return html(registerPage(team, "好きな数字は、4桁以上の数字のみ（12桁まで）で入力してください。"), 400);
        if (pin !== pinConfirm) return html(registerPage(team, "確認用の数字が一致しません。"), 400);
        pwSalt = randomHex(16);
        pwHash = await hashPin(pin, pwSalt);
        /* 確認用コピー（指導者・運営だけが参照できる。選手向け画面には出さない） */
        pwPlain = pin;
      }
      const cur = await env.DB.prepare("SELECT COALESCE(MAX(sort), 0) AS mx FROM members WHERE team_id = ?").bind(team.id).first();
      const salt = randomHex(16);
      const hash = await hashPhone(phone, salt);
      const ins = await env.DB.prepare(
        "INSERT INTO members (team_id, name, sort, phone_salt, phone_hash, phone_last4, pw_salt, pw_hash, pw_plain, birthdate, sex, sport, grade, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)"
      ).bind(team.id, name, (cur ? cur.mx : 0) + 1, salt, hash, phone.slice(-4), pwSalt, pwHash, pwPlain, birthdate, sex, sport, grade, nowIso()).run();
      const memberId = ins.meta.last_row_id;
      const token = await createSession(env, "member", team.id, memberId);
      return redirect(`/t/${team.slug}/member/${memberId}?msg=${encodeURIComponent("登録しました。こちらがあなたの個人ページです")}`,
        { "Set-Cookie": setCookie(MEMBER_COOKIE, token) });
    }
  }

  /* パスワードログイン（パスワード = 登録時に選んだ「電話番号」または「自分の好きな数字」。
     ログイン欄はパスワード1つだけに統一し、入力値とチーム内の全選手のパスワードを照合する） */
  if (rest === "/phone-login" && method === "POST") {
    const guard = requireTeam();
    if (guard) return guard;
    const f = await readForm(request);
    const { candidates } = await resolveLoginByPassword(env, team.id, f.password || "");
    if (!candidates.length) {
      return html(await teamTopPage(env, team, "", ownMemberId, "パスワードが違います。入力内容をご確認ください。パスワードを忘れた場合は、指導者か運営に確認してもらってください。"), 401);
    }
    if (candidates.length === 1) {
      const token = await createSession(env, "member", team.id, candidates[0].id);
      return redirect(`/t/${team.slug}/member/${candidates[0].id}`, { "Set-Cookie": setCookie(MEMBER_COOKIE, token) });
    }
    /* 同じパスワードの選手が複数: 名前を選んで本人を特定する（候補は認証を通過した選手だけ） */
    const pToken = randomHex(24);
    const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    await env.DB.prepare("INSERT INTO pending_logins (token, team_id, member_ids, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(pToken, team.id, JSON.stringify(candidates.map((x) => x.id)), nowIso(), expires).run();
    return html(phoneSelectPage(team, candidates, pToken));
  }

  if (rest === "/phone-login/select" && method === "POST") {
    const guard = requireTeam();
    if (guard) return guard;
    const f = await readForm(request);
    const pToken = String(f.token || "");
    const pending = await env.DB.prepare("SELECT * FROM pending_logins WHERE token = ? AND team_id = ?").bind(pToken, team.id).first();
    if (!pending || pending.expires_at < nowIso()) {
      return html(await teamTopPage(env, team, "", ownMemberId, "ログインの有効時間が切れました。もう一度、パスワードを入力してください。"), 400);
    }
    let ids = [];
    try { ids = JSON.parse(pending.member_ids || "[]"); } catch (e) { ids = []; }
    const chosenId = Number(f.member_id || 0);
    if (!ids.map(Number).includes(chosenId)) {
      const matched = [];
      for (const id of ids) { const mm2 = await getMember(env, team.id, Number(id)); if (mm2) matched.push(mm2); }
      return html(phoneSelectPage(team, matched, pToken, "名前を選んでください。"), 400);
    }
    const member = await getMember(env, team.id, chosenId);
    if (!member || Number(member.active ?? 1) === 0) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM pending_logins WHERE token = ?").bind(pToken).run();
    const token = await createSession(env, "member", team.id, member.id);
    return redirect(`/t/${team.slug}/member/${member.id}`, { "Set-Cookie": setCookie(MEMBER_COOKIE, token) });
  }

  /* 指導者画面（指導者コードで入った指導者・管理者のみ。
     選手も知っているチームコードだけの入室や、選手本人セッションでは開けない） */
  if (rest === "/coach" && method === "GET") {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    /* 一斉送信フォームは、指導者セッションで見ているときだけ出す（管理者は閲覧のみ。
       書き込み可否は個別コメントと同じ扱いで、送信ルート側でも指導者セッションを必須にする） */
    const coachSess = await getSession(env, request, COACH_COOKIE, "coach");
    const canBroadcast = !!(coachSess && Number(coachSess.team_id) === Number(team.id));
    return html(await coachPage(env, team, url.searchParams.get("msg") || "", { canBroadcast }));
  }

  /* 摂取カロリー一覧（指導者画面の別枠。2026-12-03 本人確認・了承済みで追加し、
     同日に日付選択＋全選手リスト形式へ作り替え、さらに指導者の要望に合わせて
     合計摂取カロリーだけの表示に修正）。指導者コードで入った指導者・管理者のみ。
     自チームの選手だけが見られる */
  if (rest === "/coach/meals" && method === "GET") {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    return html(await coachMealsPage(env, team, url.searchParams.get("date") || ""));
  }

  /* 全員へのコメント（一斉送信。2026-11-29 本人指示で追加）。
     書き込みは、そのチームの指導者セッションだけが行える（選手本人・他選手・管理者は不可。
     個別コメントの coachCommentGuard と同じ考え方）。検証は個別コメントと共通
     （parseCoachCommentForm：必須・500文字まで）。送信すると、対象の選手（有効な選手全員）
     ごとに通常の coach_comments を1行ずつ作る（broadcast=1 の印つき）ため、個人ページの
     表示は個別コメントとまったく同じになる */
  if (rest === "/coach/broadcast-comment" && method === "POST") {
    const s = await getSession(env, request, COACH_COOKIE, "coach");
    if (!s || Number(s.team_id) !== Number(team.id)) {
      if (ownMemberId) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/coach-login`);
    }
    const f = await readForm(request);
    const parsed = parseCoachCommentForm(f);
    if (parsed.error) {
      return html(await coachPage(env, team, "", { canBroadcast: true, broadcastError: parsed.error, broadcastBody: String(f.body || "") }), 400);
    }
    const targetRes = await env.DB.prepare("SELECT id FROM members WHERE team_id = ? AND COALESCE(active, 1) = 1 ORDER BY sort ASC, id ASC").bind(team.id).all();
    const targets = targetRes.results || [];
    const ts = nowIso();
    for (const m of targets) {
      await env.DB.prepare(
        "INSERT INTO coach_comments (team_id, member_id, body, broadcast, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(team.id, m.id, parsed.body, ts, ts).run();
    }
    /* プッシュ通知（付随処理。失敗しても一斉送信は成功扱い。2026-12-04 追加） */
    scheduleCoachCommentPush(ctx, env, team, targets.map((t) => t.id));
    return redirect(`/t/${team.slug}/coach?msg=${encodeURIComponent(`選手全員（${targets.length}名）にコメントを送信しました`)}`);
  }

  /* チーム共通の追加の測定項目の管理（追加・編集・削除。2026-11-27）。
     指導者セッション（または管理者）でのみ操作できる。選手は項目の追加・変更はできない。
     削除すると、その項目の記録値（record_values）もすべて削除する（画面側で確認必須） */
  const msn = rest.match(/^\/measure-item\/new$/);
  if (msn) {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    if (method === "GET") return html(measureItemFormPage(team, null));
    if (method === "POST") {
      const f = await readForm(request);
      const items = await teamMeasureItems(env, team.id);
      const parsed = parseMeasureItemForm(f, items);
      if (parsed.error) {
        return html(measureItemFormPage(team, null, parsed.error, { name: String(f.name || ""), unit: String(f.unit || "") }), 400);
      }
      await env.DB.prepare(
        "INSERT INTO measure_items (team_id, name, unit, created_at) VALUES (?, ?, ?, ?)"
      ).bind(team.id, parsed.name, parsed.unit, nowIso()).run();
      return redirect(`/t/${team.slug}/coach?msg=${encodeURIComponent(`測定項目「${parsed.name}」を追加しました`)}`);
    }
  }

  const mse = rest.match(/^\/measure-item\/(\d+)\/edit$/);
  if (mse) {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    const itemRow = await getMeasureItem(env, team.id, Number(mse[1]));
    if (!itemRow) return html("Not found", 404);
    if (method === "GET") return html(measureItemFormPage(team, itemRow));
    if (method === "POST") {
      const f = await readForm(request);
      const items = await teamMeasureItems(env, team.id);
      const parsed = parseMeasureItemForm(f, items, itemRow.id);
      if (parsed.error) {
        return html(measureItemFormPage(team, itemRow, parsed.error, { name: String(f.name || ""), unit: String(f.unit || "") }), 400);
      }
      await env.DB.prepare(
        "UPDATE measure_items SET name = ?, unit = ? WHERE id = ? AND team_id = ?"
      ).bind(parsed.name, parsed.unit, itemRow.id, team.id).run();
      return redirect(`/t/${team.slug}/coach?msg=${encodeURIComponent(`測定項目「${parsed.name}」を保存しました`)}`);
    }
  }

  const msd = rest.match(/^\/measure-item\/(\d+)\/delete$/);
  if (msd && method === "POST") {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    const itemRow = await getMeasureItem(env, team.id, Number(msd[1]));
    if (!itemRow) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM record_values WHERE team_id = ? AND item_id = ?").bind(team.id, itemRow.id).run();
    await env.DB.prepare("DELETE FROM measure_items WHERE id = ? AND team_id = ?").bind(itemRow.id, team.id).run();
    return redirect(`/t/${team.slug}/coach?msg=${encodeURIComponent(`測定項目「${itemRow.name}」を削除しました`)}`);
  }

  /* 指導者向けCSVダウンロード（自チーム分のみ。指導者セッションまたは管理者のみ取得可） */
  if (rest === "/export-latest.csv" && method === "GET") {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    return coachExportLatestCsv(env, team);
  }
  if (rest === "/export-all.csv" && method === "GET") {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    return coachExportAllCsv(env, team);
  }
  if (rest === "/export-conditioning.csv" && method === "GET") {
    if (!(await hasCoachAccess(env, request, team))) return redirect(`/t/${team.slug}/coach-login`);
    return coachExportConditioningCsv(env, team);
  }

  /* 電話番号の再登録（リセット済み・未登録の選手が自分で行う） */
  const sm = rest.match(/^\/member\/(\d+)\/set-phone$/);
  if (sm) {
    const member = await getMember(env, team.id, Number(sm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (member.phone_hash && !adminFlag) return redirect(`/t/${team.slug}/member/${member.id}`);
    const guard = requireTeam();
    if (guard) return guard;
    if (method === "GET") return html(setPhonePage(team, member));
    if (method === "POST") {
      const f = await readForm(request);
      const phone = normalizePhone(f.phone || "");
      const phoneConfirm = normalizePhone(f.phone_confirm || "");
      if (!isValidPhone(phone)) return html(setPhonePage(team, member, "電話番号の形式が正しくありません（10〜11桁の数字で入力してください）。"), 400);
      if (phone !== phoneConfirm) return html(setPhonePage(team, member, "確認用の電話番号が一致しません。"), 400);
      const salt = randomHex(16);
      const hash = await hashPhone(phone, salt);
      await env.DB.prepare("UPDATE members SET phone_salt = ?, phone_hash = ?, phone_last4 = ? WHERE id = ?")
        .bind(salt, hash, phone.slice(-4), member.id).run();
      const token = await createSession(env, "member", team.id, member.id);
      return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent("電話番号を登録しました")}`,
        { "Set-Cookie": setCookie(MEMBER_COOKIE, token) });
    }
  }

  /* 本人によるパスワード変更（電話番号⇔好きな数字の切り替え・数字の変更）。
     変更すると、指導者・運営の画面で見える確認用の数字も新しいものに更新される。
     ログイン中の本人のセッションは維持する（自分で変更して自分が締め出されないように） */
  const pwm = rest.match(/^\/member\/(\d+)\/password$/);
  if (pwm) {
    const member = await getMember(env, team.id, Number(pwm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (!(await memberAccess(env, request, team, member))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    if (method === "GET") return html(passwordSettingsPage(team, member));
    if (method === "POST") {
      const f = await readForm(request);
      const pwMode = String(f.pw_mode || "phone") === "custom" ? "custom" : "phone";
      if (pwMode === "phone") {
        await env.DB.prepare("UPDATE members SET pw_salt = '', pw_hash = '', pw_plain = '' WHERE id = ?").bind(member.id).run();
        return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent("パスワードを電話番号に変更しました")}`);
      }
      const pin = normalizePin(f.custom_pw || "");
      const pinConfirm = normalizePin(f.custom_pw_confirm || "");
      if (!isValidPin(pin)) return html(passwordSettingsPage(team, member, "好きな数字は、4桁以上の数字のみ（12桁まで）で入力してください。"), 400);
      if (pin !== pinConfirm) return html(passwordSettingsPage(team, member, "確認用の数字が一致しません。"), 400);
      const pwSalt = randomHex(16);
      const pwHash = await hashPin(pin, pwSalt);
      await env.DB.prepare("UPDATE members SET pw_salt = ?, pw_hash = ?, pw_plain = ? WHERE id = ?")
        .bind(pwSalt, pwHash, pin, member.id).run();
      return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent("パスワードを自分の好きな数字に変更しました")}`);
    }
  }

  /* 本人によるプロフィール（生年月日・性別・競技）の登録・変更。
     目安の摂取カロリーの基礎代謝方式（方式B）と、PAL（競技の標準値）に使う。ガードはパスワード変更と同じ
     （本人セッション必須。他の選手・指導者・運営のなりすまし変更は不可） */
  const prm = rest.match(/^\/member\/(\d+)\/profile$/);
  if (prm) {
    const member = await getMember(env, team.id, Number(prm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (!(await memberAccess(env, request, team, member))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    /* 現在の顔写真（フォームのプレビュー・エラー時の再表示用） */
    const curPhotoRow = await getProfilePhoto(env, member.id);
    const curPhotoId = profilePhotoHasEntity(curPhotoRow) ? Number(curPhotoRow.id) : null;
    if (method === "GET") return html(profileSettingsPage(team, member, "", curPhotoId));
    if (method === "POST") {
      /* 顔写真を含むため multipart で受け、readForm ではなく formData を直接読む（食事記録と同じ） */
      const fd = await request.formData();
      const f = formFields(fd);
      const file = fd.get("photo");
      const hasFile = !!file && typeof file !== "string" && Number(file.size) > 0;
      const fileError = hasFile ? mealPhotoFileError(file) : "";
      const birthdate = String(f.birthdate || "").trim();
      const sex = String(f.sex || "");
      if (!isValidBirthdate(birthdate)) return html(profileSettingsPage(team, member, "生年月日を正しく入力してください。", curPhotoId), 400);
      if (sex !== "male" && sex !== "female") return html(profileSettingsPage(team, member, "性別を選んでください。", curPhotoId), 400);
      /* 競技は任意項目：SPORT_PALS のキーでなければ未保存（空）として扱い、
         その場合はチーム設定のPALで計算する（従来どおり） */
      const picked = SPORT_PALS.find((s) => s.key === String(f.sport || ""));
      const sport = picked ? picked.key : "";
      /* 理想体重（目標体重）は任意項目（2026-12-03 追加）：空欄は未設定（NULL）に戻す。
         入力がある場合は 20〜200kg の範囲だけを受け付ける（小数第1位まで） */
      const iwRaw = String(f.ideal_weight || "").trim();
      let idealWeight = null;
      if (iwRaw !== "") {
        idealWeight = num(iwRaw);
        if (idealWeight === null || idealWeight < 20 || idealWeight > 200) {
          return html(profileSettingsPage(team, member, "理想体重は20〜200kgの範囲で入力してください（空欄にすると未設定に戻ります）。", curPhotoId), 400);
        }
        idealWeight = Math.round(idealWeight * 10) / 10;
      }
      if (fileError) return html(profileSettingsPage(team, member, fileError, curPhotoId), 400);
      /* 学年は任意項目（2026-12-03 追加）：1〜3年のときだけ保存し、それ以外は未設定（NULL） */
      const grade = gradeFromInput(f.grade);
      await env.DB.prepare("UPDATE members SET birthdate = ?, sex = ?, sport = ?, ideal_weight = ?, grade = ? WHERE id = ?").bind(birthdate, sex, sport, idealWeight, grade, member.id).run();
      /* 顔写真（2026-12-03 追加）：新しい写真が選ばれていれば差し替え（古い実体は
         storeProfilePhoto 内で消す）、削除チェックがあれば実体ごと消す */
      if (hasFile) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await storeProfilePhoto(env, team.id, member.id, String(file.type || "image/jpeg"), bytes);
      } else if (String(fd.get("remove_photo") || "") === "1") {
        await deleteProfilePhoto(env, member.id);
      }
      return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent("プロフィールを保存しました")}`);
    }
  }

  /* 指導者による選手情報の編集（2026-12-03 本人指示で追加）。
     指導者画面から、自チームの選手の名前とプロフィール（生年月日・性別・競技・
     理想体重）を変更できる。ガードは hasCoachAccess（そのチームの指導者
     セッション、または管理者）で、対象は getMember で自チームの選手に限定する。
     選手本人は従来のプロフィール設定（/profile）を使う（このルートでは変更
     させない）。測定記録の編集は /coach-edit で扱い、ここでは広げない */
  const cpm = rest.match(/^\/member\/(\d+)\/coach-profile$/);
  if (cpm) {
    const member = await getMember(env, team.id, Number(cpm[1]));
    if (!member) return html("Not found", 404);
    if (!(await hasCoachAccess(env, request, team))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      if (ownMemberId) return redirect(`/t/${team.slug}/member/${member.id}/profile`);
      return redirect(`/t/${team.slug}/coach-login`);
    }
    /* 現在の顔写真（フォームのプレビュー・エラー時の再表示用） */
    const curPhotoRow = await getProfilePhoto(env, member.id);
    const curPhotoId = profilePhotoHasEntity(curPhotoRow) ? Number(curPhotoRow.id) : null;
    if (method === "GET") return html(coachProfilePage(team, member, "", curPhotoId));
    if (method === "POST") {
      /* 顔写真を含むため multipart で受け、readForm ではなく formData を直接読む */
      const fd = await request.formData();
      const f = formFields(fd);
      const file = fd.get("photo");
      const hasFile = !!file && typeof file !== "string" && Number(file.size) > 0;
      const fileError = hasFile ? mealPhotoFileError(file) : "";
      const name = String(f.name || "").trim();
      if (!name) return html(coachProfilePage(team, member, "名前を入力してください。", curPhotoId), 400);
      if (name !== member.name) {
        const dup = await env.DB.prepare("SELECT id FROM members WHERE team_id = ? AND name = ? AND id != ?").bind(team.id, name, member.id).first();
        if (dup) return html(coachProfilePage(team, member, "その名前は、同じチームの別の選手がすでに使っています。", curPhotoId), 400);
      }
      /* 生年月日・性別は、入力がある場合だけ検証して更新する（未登録の選手に
         無理に登録させないため）。片方だけの入力はエラーにする */
      let birthdate = member.birthdate || "";
      let sex = member.sex || "";
      const bdIn = String(f.birthdate || "").trim();
      const sexIn = String(f.sex || "");
      if (bdIn !== "" || sexIn !== "") {
        if (!isValidBirthdate(bdIn)) return html(coachProfilePage(team, member, "生年月日を正しく入力してください。", curPhotoId), 400);
        if (sexIn !== "male" && sexIn !== "female") return html(coachProfilePage(team, member, "性別を選んでください。", curPhotoId), 400);
        birthdate = bdIn;
        sex = sexIn;
      }
      /* 競技・理想体重の扱いは本人のプロフィール保存と同じ */
      const picked = SPORT_PALS.find((s) => s.key === String(f.sport || ""));
      const sport = picked ? picked.key : "";
      const iwRaw = String(f.ideal_weight || "").trim();
      let idealWeight = null;
      if (iwRaw !== "") {
        idealWeight = num(iwRaw);
        if (idealWeight === null || idealWeight < 20 || idealWeight > 200) {
          return html(coachProfilePage(team, member, "理想体重は20〜200kgの範囲で入力してください（空欄にすると未設定に戻ります）。", curPhotoId), 400);
        }
        idealWeight = Math.round(idealWeight * 10) / 10;
      }
      if (fileError) return html(coachProfilePage(team, member, fileError, curPhotoId), 400);
      /* 学年は任意項目（2026-12-03 追加）：1〜3年のときだけ保存し、それ以外は未設定（NULL） */
      const grade = gradeFromInput(f.grade);
      await env.DB.prepare("UPDATE members SET name = ?, birthdate = ?, sex = ?, sport = ?, ideal_weight = ?, grade = ? WHERE id = ?").bind(name, birthdate, sex, sport, idealWeight, grade, member.id).run();
      /* 顔写真（2026-12-03 追加）：指導者からも登録・変更・削除できる（本人側と同じ扱い） */
      if (hasFile) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await storeProfilePhoto(env, team.id, member.id, String(file.type || "image/jpeg"), bytes);
      } else if (String(fd.get("remove_photo") || "") === "1") {
        await deleteProfilePhoto(env, member.id);
      }
      return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent("選手情報を保存しました")}`);
    }
  }

  /* 指導者による選手の削除（2026-12-03 本人指示で追加）。
     確認画面（GET）を必ず挟み、POSTで関連記録ごと完全に削除する
     （deleteMemberCompletely）。ガードは選手情報の編集と同じ */
  const cdm = rest.match(/^\/member\/(\d+)\/coach-delete$/);
  if (cdm) {
    const member = await getMember(env, team.id, Number(cdm[1]));
    if (!member) return html("Not found", 404);
    if (!(await hasCoachAccess(env, request, team))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      if (ownMemberId) return redirect(`/t/${team.slug}/member/${member.id}`);
      return redirect(`/t/${team.slug}/coach-login`);
    }
    if (method === "GET") return html(await coachDeleteMemberPage(env, team, member));
    if (method === "POST") {
      const deletedName = member.name;
      await deleteMemberCompletely(env, team, member);
      return redirect(`/t/${team.slug}/coach?msg=${encodeURIComponent(`選手「${deletedName}」さんを削除しました`)}`);
    }
  }

  /* 指導者による測定値の入力（2026-12-03 本人確認・了承済みで追加）。
     指導者画面から、自チームの選手の測定値を新規入力できるようにする（従来は
     入口自体が無く、入力は選手本人だけだった）。フォームと保存処理は本人の
     入力（/new）と共用（createMeasurementRecord）で、検証・保存内容は完全に
     同じ。ガードは選手情報の編集・削除と同じ hasCoachAccess＋自チーム限定。
     すでに入っている記録の「編集」は /coach-edit で扱い、ここでは広げない */
  const cnm = rest.match(/^\/member\/(\d+)\/coach-new$/);
  if (cnm) {
    const member = await getMember(env, team.id, Number(cnm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (!(await hasCoachAccess(env, request, team))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      if (ownMemberId) return redirect(`/t/${team.slug}/member/${member.id}`);
      return redirect(`/t/${team.slug}/coach-login`);
    }
    if (method === "GET") return html(await inputFormPage(env, team, member, "", null, true));
    if (method === "POST") return createMeasurementRecord(env, team, member, request, true);
  }

  /* プッシュ通知の購読登録・解除（2026-12-04 本人指示で追加）。
     選手本人のセッションでのみ操作でき、他人の購読は操作できない。
     登録は endpoint（端末＝ブラウザの購読先）単位で、同じ endpoint は
     本人に紐づけ直す（上書き）。解除は自分の購読行だけを消す */
  const pushRoute = rest.match(/^\/member\/(\d+)\/push-(subscribe|unsubscribe)$/);
  if (pushRoute && method === "POST") {
    const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    const targetId = Number(pushRoute[1]);
    if (!ownMemberId || ownMemberId !== targetId) return jsonRes({ ok: false, error: "forbidden" }, 403);
    const member = await getMember(env, team.id, targetId);
    if (!member) return jsonRes({ ok: false, error: "not_found" }, 404);
    let data = null;
    try { data = await request.json(); } catch (e) { data = null; }
    const endpoint = data && typeof data.endpoint === "string" ? data.endpoint.trim() : "";
    if (!endpoint || endpoint.length > 1000 || !/^https:\/\//.test(endpoint)) {
      return jsonRes({ ok: false, error: "bad_endpoint" }, 400);
    }
    if (pushRoute[2] === "subscribe") {
      const keys = (data && data.keys) || {};
      const p256dh = typeof keys.p256dh === "string" ? keys.p256dh.trim() : "";
      const auth = typeof keys.auth === "string" ? keys.auth.trim() : "";
      if (!p256dh || p256dh.length > 300 || !auth || auth.length > 100) {
        return jsonRes({ ok: false, error: "bad_keys" }, 400);
      }
      const ts = nowIso();
      await env.DB.prepare(
        `INSERT INTO push_subscriptions (team_id, member_id, endpoint, p256dh, auth, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET team_id = excluded.team_id, member_id = excluded.member_id,
           p256dh = excluded.p256dh, auth = excluded.auth, updated_at = excluded.updated_at`
      ).bind(team.id, member.id, endpoint, p256dh, auth, ts, ts).run();
      return jsonRes({ ok: true });
    }
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE member_id = ? AND endpoint = ?").bind(member.id, endpoint).run();
    return jsonRes({ ok: true });
  }

  /* 個人ページ */
  const mm = rest.match(/^\/member\/(\d+)$/);
  if (mm && method === "GET") {
    const member = await getMember(env, team.id, Number(mm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (await memberAccess(env, request, team, member)) {
      const ownView = !!(ownMemberId && ownMemberId === Number(member.id));
      return html(await personalPage(env, team, member, url.searchParams.get("msg") || "", ownView, false, "", url.searchParams.get("mw") || ""));
    }
    /* 指導者ビュー: そのチームの指導者セッション（または管理者）なら閲覧専用で開ける */
    if (await hasCoachAccess(env, request, team)) {
      return html(await personalPage(env, team, member, url.searchParams.get("msg") || "", false, true, "", url.searchParams.get("mw") || ""));
    }
    if (ownMemberId && ownMemberId !== Number(member.id)) {
      return html(memberForbiddenPage(team, ownMemberId), 403);
    }
    if (hasTeam) {
      if (!member.phone_hash) return html(setPhonePage(team, member));
      return redirect(`/t/${team.slug}?msg=${encodeURIComponent("個人ページを見るには、ログインしてください")}`);
    }
    return html(teamCodePage(team));
  }

  /* 入力フォーム */
  const nm = rest.match(/^\/member\/(\d+)\/new$/);
  if (nm) {
    const member = await getMember(env, team.id, Number(nm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (!(await memberAccess(env, request, team, member))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    if (method === "GET") return html(await inputFormPage(env, team, member));
    if (method === "POST") return createMeasurementRecord(env, team, member, request, false);
  }

  /* 目標の設定・変更（2026-11-23 の分離で新設。測定の入力とは独立に、
     その選手本人のセッションでいつでも行える。保存は goals テーブルへの新規登録のみで、
     測定記録には一切触らない＝目標の変更で測定値は変わらない。
     ガードは入力フォーム（/new）と同じ memberAccess を使う） */
  const gm = rest.match(/^\/member\/(\d+)\/goal$/);
  if (gm) {
    const member = await getMember(env, team.id, Number(gm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (!(await memberAccess(env, request, team, member))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    if (method === "GET") return html(await goalFormPage(env, team, member));
    if (method === "POST") {
      const f = await readForm(request);
      const vals = {
        prev_rating: String(f.prev_rating ?? ""), prev_effort: String(f.prev_effort || ""),
        body_goal: String(f.body_goal || ""), aspiration: String(f.aspiration || ""),
      };
      /* 達成度（星）は任意。値が入っているときだけ範囲（1〜5）をチェックする */
      let rating = num(f.prev_rating);
      if (rating !== null) {
        if (rating < 1 || rating > 5) {
          return html(await goalFormPage(env, team, member, "いまの目標の達成度（星）は1〜5で選んでください。", vals), 400);
        }
        rating = Math.round(rating);
      }
      const effort = String(f.prev_effort || "").trim();
      const bodyGoal = String(f.body_goal || "").trim();
      const aspiration = String(f.aspiration || "").trim();
      /* 振り返りも新しい目標も何も無い送信は、空の記録を作らないようエラーにする */
      if (rating === null && !effort && !bodyGoal && !aspiration) {
        return html(await goalFormPage(env, team, member, "振り返りか、新しい目標のどちらかを入力してください。", vals), 400);
      }
      /* 保存形式は records の目標まわりとそろえる（統合した目標の全文→body_goal_type。
         表示は goalCombinedText をそのまま使える） */
      await env.DB.prepare(
        `INSERT INTO goals (team_id, member_id, prev_rating, prev_effort,
                            body_goal_type, body_goal_value, action_goals, action_free, aspiration, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        team.id, member.id, rating, effort,
        bodyGoal, "",
        JSON.stringify([]), "",
        aspiration, nowIso()
      ).run();
      return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent("目標を設定しました")}`);
    }
  }

  /* 過去の記録の編集（その選手本人のセッションでのみ可。
     指導者ビュー・管理者・他の選手・チーム入室だけでは開けない。
     回の番号は変えず、その回の内容だけを上書きする） */
  const em = rest.match(/^\/member\/(\d+)\/edit\/(\d+)$/);
  if (em) {
    const member = await getMember(env, team.id, Number(em[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0) return html(memberDisabledPage(team), 404);
    if (ownMemberId !== Number(member.id)) {
      if (ownMemberId) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    const record = await getRecord(env, member.id, Number(em[2]));
    if (!record) return html("Not found", 404);
    if (method === "GET") return html(await editFormPage(env, team, member, record));
    if (method === "POST") return updateMeasurementRecord(env, team, member, record, request, false);
  }

  /* 指導者による測定記録の編集（2026-12-03 本人追加指示）。
     指導者ビューの個人ページ（測定の推移・履歴）から、自チームの選手の既存の
     測定記録を編集できるようにする。フォームと保存処理は本人の編集（/edit）と
     共用（updateMeasurementRecord）で、検証・保存内容は完全に同じ。ガードは
     測定入力（/coach-new）と同じ hasCoachAccess＋自チーム限定。記録の削除は
     従来どおり選手本人のみで、このルートでは扱わない（フォームにも削除の
     導線を出さない） */
  const cem = rest.match(/^\/member\/(\d+)\/coach-edit\/(\d+)$/);
  if (cem) {
    const member = await getMember(env, team.id, Number(cem[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    if (!(await hasCoachAccess(env, request, team))) {
      if (ownMemberId && ownMemberId !== Number(member.id)) return html(memberForbiddenPage(team, ownMemberId), 403);
      if (ownMemberId) return redirect(`/t/${team.slug}/member/${member.id}`);
      return redirect(`/t/${team.slug}/coach-login`);
    }
    const record = await getRecord(env, member.id, Number(cem[2]));
    if (!record) return html("Not found", 404);
    if (method === "GET") return html(await editFormPage(env, team, member, record, "", null, null, true));
    if (method === "POST") return updateMeasurementRecord(env, team, member, record, request, true);
  }

  /* 過去の記録の削除（その選手本人のセッションでのみ可。2026-11-17 ユーザー指示で追加）。
     指導者ビュー・管理者・他の選手・チーム入室だけでは削除できない（編集と同じガード）。
     削除した回の番号は振り直さず欠番のままにする（内部の採番を安定させるため。
     画面表示は日付ベースなので、欠番がそのまま見た目に出ることはない）。
     新しい回の番号は「最大の回番号＋1」で採番するので、欠番があっても番号は重ならない */
  const drm = rest.match(/^\/member\/(\d+)\/delete\/(\d+)$/);
  if (drm && method === "POST") {
    const member = await getMember(env, team.id, Number(drm[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0) return html(memberDisabledPage(team), 404);
    if (ownMemberId !== Number(member.id)) {
      if (ownMemberId) return html(memberForbiddenPage(team, ownMemberId), 403);
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    const record = await getRecord(env, member.id, Number(drm[2]));
    if (!record) return html("Not found", 404);
    /* 追加項目の値（record_values）もあわせて消す（2026-11-27） */
    await env.DB.prepare("DELETE FROM record_values WHERE record_id = ?").bind(record.id).run();
    await env.DB.prepare("DELETE FROM records WHERE id = ? AND member_id = ?").bind(record.id, member.id).run();
    return redirect(`/t/${team.slug}/member/${member.id}?msg=${encodeURIComponent(`${fmtDateR(record.created_at)}の記録を削除しました`)}`);
  }

  /* トレーニング記録（測定回とは独立。その選手本人のセッションでのみ追加・編集・削除できる。
     指導者ビュー・管理者・他の選手・チーム入室だけでは操作できない） */
  const trainingGuard = async (memberId) => {
    const member = await getMember(env, team.id, memberId);
    if (!member) return { error: html("Not found", 404) };
    if (Number(member.active ?? 1) === 0) return { error: html(memberDisabledPage(team), 404) };
    if (ownMemberId !== Number(member.id)) {
      if (ownMemberId) return { error: html(memberForbiddenPage(team, ownMemberId), 403) };
      return { error: redirect(`/t/${team.slug}/member/${member.id}`) };
    }
    return { member };
  };

  const tn = rest.match(/^\/member\/(\d+)\/training\/new$/);
  if (tn) {
    const g = await trainingGuard(Number(tn[1]));
    if (g.error) return g.error;
    const items = await memberTrainingItems(env, g.member.id);
    if (method === "GET") return html(trainingFormPage(team, g.member, null, "", null, items));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = await parseTrainingForm(env, g.member.id, f);
      if (parsed.error) {
        return html(trainingFormPage(team, g.member, null, parsed.error,
          { item: String(f.item || ""), log_date: String(f.log_date || ""), value: String(f.value || "") }, items), 400);
      }
      await env.DB.prepare(
        "INSERT INTO training_logs (team_id, member_id, item, log_date, value, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(team.id, g.member.id, parsed.item.key, parsed.date, parsed.value, nowIso()).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent(`${parsed.item.label}の記録を追加しました`)}`);
    }
  }

  /* 一括入力（2026-12-06 本人指示で追加）：日付1つ＋全種目の入力欄で、
     数値が入っている種目だけを記録する。ガードは1件ずつの入力と共通＝trainingGuard。
     保存する記録の形式は1件ずつの入力と同一 */
  const tb = rest.match(/^\/member\/(\d+)\/training\/bulk$/);
  if (tb) {
    const g = await trainingGuard(Number(tb[1]));
    if (g.error) return g.error;
    const items = await memberTrainingItems(env, g.member.id);
    if (method === "GET") return html(trainingBulkFormPage(team, g.member, "", null, items));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = parseTrainingBulkForm(f, items);
      if (parsed.error) {
        const vals = {
          log_date: String(f.log_date || ""),
          values: items.map((_, i) => String(f[`bulk_value_${i}`] ?? "")),
        };
        return html(trainingBulkFormPage(team, g.member, parsed.error, vals, items), 400);
      }
      const ts = nowIso();
      for (const e of parsed.entries) {
        await env.DB.prepare(
          "INSERT INTO training_logs (team_id, member_id, item, log_date, value, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(team.id, g.member.id, e.item.key, parsed.date, e.value, ts).run();
      }
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent(`${parsed.entries.length}件の記録を追加しました`)}`);
    }
  }

  const te = rest.match(/^\/member\/(\d+)\/training\/(\d+)\/edit$/);
  if (te) {
    const g = await trainingGuard(Number(te[1]));
    if (g.error) return g.error;
    const log = await getTrainingLog(env, g.member.id, Number(te[2]));
    if (!log) return html("Not found", 404);
    const items = await memberTrainingItems(env, g.member.id);
    if (method === "GET") return html(trainingFormPage(team, g.member, log, "", null, items));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = await parseTrainingForm(env, g.member.id, f);
      if (parsed.error) {
        return html(trainingFormPage(team, g.member, log, parsed.error,
          { item: String(f.item || ""), log_date: String(f.log_date || ""), value: String(f.value || "") }, items), 400);
      }
      await env.DB.prepare(
        "UPDATE training_logs SET item = ?, log_date = ?, value = ? WHERE id = ? AND member_id = ?"
      ).bind(parsed.item.key, parsed.date, parsed.value, log.id, g.member.id).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("トレーニング記録を修正しました")}`);
    }
  }

  const td = rest.match(/^\/member\/(\d+)\/training\/(\d+)\/delete$/);
  if (td && method === "POST") {
    const g = await trainingGuard(Number(td[1]));
    if (g.error) return g.error;
    const log = await getTrainingLog(env, g.member.id, Number(td[2]));
    if (!log) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM training_logs WHERE id = ? AND member_id = ?").bind(log.id, g.member.id).run();
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("トレーニング記録を削除しました")}`);
  }

  /* 選手が追加した種目（カスタム種目）の追加・編集・削除。
     操作できるのはその選手本人のセッションだけ（trainingGuard を共用）。
     種目を削除すると、その種目の記録も一緒に削除する（確認ダイアログは個人ページ側で出す） */
  const tin = rest.match(/^\/member\/(\d+)\/training-item\/new$/);
  if (tin) {
    const g = await trainingGuard(Number(tin[1]));
    if (g.error) return g.error;
    if (method === "GET") return html(trainingItemFormPage(team, g.member, null));
    if (method === "POST") {
      const f = await readForm(request);
      const rows = await memberCustomItemRows(env, g.member.id);
      const parsed = parseTrainingItemForm(f, rows);
      if (parsed.error) {
        return html(trainingItemFormPage(team, g.member, null, parsed.error,
          { name: String(f.name || ""), unit: String(f.unit || "") }), 400);
      }
      await env.DB.prepare(
        "INSERT INTO training_items (team_id, member_id, name, unit, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(team.id, g.member.id, parsed.name, parsed.unit, nowIso()).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent(`種目「${parsed.name}」を追加しました`)}`);
    }
  }

  const tie = rest.match(/^\/member\/(\d+)\/training-item\/(\d+)\/edit$/);
  if (tie) {
    const g = await trainingGuard(Number(tie[1]));
    if (g.error) return g.error;
    const itemRow = await getCustomTrainingItem(env, g.member.id, Number(tie[2]));
    if (!itemRow) return html("Not found", 404);
    if (method === "GET") return html(trainingItemFormPage(team, g.member, itemRow));
    if (method === "POST") {
      const f = await readForm(request);
      const rows = await memberCustomItemRows(env, g.member.id);
      const parsed = parseTrainingItemForm(f, rows, itemRow.id);
      if (parsed.error) {
        return html(trainingItemFormPage(team, g.member, itemRow, parsed.error,
          { name: String(f.name || ""), unit: String(f.unit || "") }), 400);
      }
      await env.DB.prepare(
        "UPDATE training_items SET name = ?, unit = ? WHERE id = ? AND member_id = ?"
      ).bind(parsed.name, parsed.unit, itemRow.id, g.member.id).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("種目を修正しました")}`);
    }
  }

  const tid = rest.match(/^\/member\/(\d+)\/training-item\/(\d+)\/delete$/);
  if (tid && method === "POST") {
    const g = await trainingGuard(Number(tid[1]));
    if (g.error) return g.error;
    const itemRow = await getCustomTrainingItem(env, g.member.id, Number(tid[2]));
    if (!itemRow) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM training_logs WHERE member_id = ? AND item = ?").bind(g.member.id, `custom:${itemRow.id}`).run();
    await env.DB.prepare("DELETE FROM training_items WHERE id = ? AND member_id = ?").bind(itemRow.id, g.member.id).run();
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent(`種目「${itemRow.name}」を削除しました`)}`);
  }

  /* コンディショニング記録（日々の独立記録。測定回とは独立。その選手本人のセッションでのみ
     追加・編集・削除できる。ガードはトレーニング記録と共通＝trainingGuard） */
  const cn = rest.match(/^\/member\/(\d+)\/conditioning\/new$/);
  if (cn) {
    const g = await trainingGuard(Number(cn[1]));
    if (g.error) return g.error;
    if (method === "GET") return html(conditioningFormPage(team, g.member, null));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = parseConditioningForm(f);
      if (parsed.error) {
        return html(conditioningFormPage(team, g.member, null, parsed.error,
          { log_date: String(f.log_date || ""), sleep_hours: String(f.sleep_hours ?? ""), fatigue: String(f.fatigue ?? ""), pain: String(f.pain ?? ""), pain_note: String(f.pain_note ?? "") }), 400);
      }
      await env.DB.prepare(
        "INSERT INTO conditioning_logs (team_id, member_id, log_date, sleep_hours, fatigue, pain, pain_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(team.id, g.member.id, parsed.date, parsed.sleep, parsed.fatigue, parsed.pain, parsed.painNote, nowIso(), nowIso()).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("コンディショニングを記録しました")}`);
    }
  }

  const ce = rest.match(/^\/member\/(\d+)\/conditioning\/(\d+)\/edit$/);
  if (ce) {
    const g = await trainingGuard(Number(ce[1]));
    if (g.error) return g.error;
    const log = await getConditioningLog(env, g.member.id, Number(ce[2]));
    if (!log) return html("Not found", 404);
    if (method === "GET") return html(conditioningFormPage(team, g.member, log));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = parseConditioningForm(f);
      if (parsed.error) {
        return html(conditioningFormPage(team, g.member, log, parsed.error,
          { log_date: String(f.log_date || ""), sleep_hours: String(f.sleep_hours ?? ""), fatigue: String(f.fatigue ?? ""), pain: String(f.pain ?? ""), pain_note: String(f.pain_note ?? "") }), 400);
      }
      await env.DB.prepare(
        "UPDATE conditioning_logs SET log_date = ?, sleep_hours = ?, fatigue = ?, pain = ?, pain_note = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(parsed.date, parsed.sleep, parsed.fatigue, parsed.pain, parsed.painNote, nowIso(), log.id, g.member.id).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("コンディショニング記録を修正しました")}`);
    }
  }

  const cd = rest.match(/^\/member\/(\d+)\/conditioning\/(\d+)\/delete$/);
  if (cd && method === "POST") {
    const g = await trainingGuard(Number(cd[1]));
    if (g.error) return g.error;
    const log = await getConditioningLog(env, g.member.id, Number(cd[2]));
    if (!log) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM conditioning_logs WHERE id = ? AND member_id = ?").bind(log.id, g.member.id).run();
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("コンディショニング記録を削除しました")}`);
  }

  /* 食事記録の写真配信（認証付き）。開けるのは本人のセッション（または管理者）と、
     自チームの指導者ビューだけ。他の選手・未ログインには出さない。
     保存先は R2（r2_key）が主で、移行前の写真は D1 の BLOB（data）から読む両対応。
     R2 の公開URLは作らず、必ずこの認証付きルートを通す。
     保存期間（3か月）を過ぎて自動削除された写真は出さない */
  const mph = rest.match(/^\/member\/(\d+)\/meal-photo\/(\d+)$/);
  if (mph && method === "GET") {
    const member = await getMember(env, team.id, Number(mph[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    const canView = (await memberAccess(env, request, team, member)) || (await hasCoachAccess(env, request, team));
    if (!canView) {
      if (ownMemberId && ownMemberId !== Number(member.id)) {
        return html(memberForbiddenPage(team, ownMemberId), 403);
      }
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    const photo = await getMealPhoto(env, member.id, Number(mph[2]));
    if (!photo || photo.purged_at) return html("Not found", 404);
    if (photo.r2_key && env.PHOTOS) {
      const obj = await env.PHOTOS.get(String(photo.r2_key)).catch(() => null);
      if (obj) {
        return new Response(obj.body, {
          status: 200,
          headers: {
            "Content-Type": String(photo.mime || "image/jpeg"),
            "Content-Length": String(obj.size),
            "Cache-Control": "private, max-age=3600",
          },
        });
      }
    }
    if (!photo.data) return html("Not found", 404);
    const bytes = photo.data instanceof Uint8Array ? photo.data : new Uint8Array(photo.data);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": String(photo.mime || "image/jpeg"),
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  /* プロフィールの顔写真配信（認証付き。2026-12-03 追加）。開けるのは本人の
     セッション（または管理者）と、自チームの指導者ビューだけ（食事写真と同じ認可）。
     保存先は R2（r2_key）が主で、バインディングが無い環境では D1 の BLOB から読む。
     R2 の公開URLは作らず、必ずこの認証付きルートを通す。
     顔写真は保存期間による自動削除の対象ではないため、purge の確認はしない */
  const pph = rest.match(/^\/member\/(\d+)\/photo$/);
  if (pph && method === "GET") {
    const member = await getMember(env, team.id, Number(pph[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    const canView = (await memberAccess(env, request, team, member)) || (await hasCoachAccess(env, request, team));
    if (!canView) {
      if (ownMemberId && ownMemberId !== Number(member.id)) {
        return html(memberForbiddenPage(team, ownMemberId), 403);
      }
      return redirect(`/t/${team.slug}/member/${member.id}`);
    }
    const photo = await getProfilePhoto(env, member.id);
    if (!profilePhotoHasEntity(photo)) return html("Not found", 404);
    if (photo.r2_key && env.PHOTOS) {
      const obj = await env.PHOTOS.get(String(photo.r2_key)).catch(() => null);
      if (obj) {
        return new Response(obj.body, {
          status: 200,
          headers: {
            "Content-Type": String(photo.mime || "image/jpeg"),
            "Content-Length": String(obj.size),
            "Cache-Control": "private, max-age=3600",
          },
        });
      }
    }
    if (!photo.data) return html("Not found", 404);
    const bytes = photo.data instanceof Uint8Array ? photo.data : new Uint8Array(photo.data);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": String(photo.mime || "image/jpeg"),
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  /* 食事記録（写真＋テキスト。その選手本人のセッションでのみ追加・編集・削除できる。
     指導者ビュー・管理者・他の選手・チーム入室だけでは操作できない。ガードは
     トレーニング記録と共通＝trainingGuard）。
     フォームは写真を含むため multipart で受け、readForm ではなく formData を直接読む */
  const mealNew = rest.match(/^\/member\/(\d+)\/meal\/new$/);
  if (mealNew) {
    const g = await trainingGuard(Number(mealNew[1]));
    if (g.error) return g.error;
    if (method === "GET") return html(mealFormPage(team, g.member, null, null));
    if (method === "POST") {
      /* 追加のついでに、3か月を過ぎた写真の自動削除（その選手の分だけ）も行う */
      try { await purgeOldMealPhotos(env, g.member.id); } catch (e) {}
      const fd = await request.formData();
      const parsed = parseMealForm(fd);
      const file = fd.get("photo");
      const hasFile = !!file && typeof file !== "string" && Number(file.size) > 0;
      const fileError = hasFile ? mealPhotoFileError(file) : "";
      if (parsed.error || fileError) {
        return html(mealFormPage(team, g.member, null, null, parsed.error || fileError,
          { log_date: String(fd.get("log_date") || ""), meal_type: String(fd.get("meal_type") || ""), memo: String(fd.get("memo") || "") }), 400);
      }
      const ins = await env.DB.prepare(
        "INSERT INTO meal_logs (team_id, member_id, log_date, meal_type, memo, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(team.id, g.member.id, parsed.date, parsed.mealType, parsed.memo, nowIso(), nowIso()).run();
      const logId = ins && ins.meta ? Number(ins.meta.last_row_id) : 0;
      if (hasFile && logId) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await storeMealPhoto(env, team.id, g.member.id, logId, String(file.type || "image/jpeg"), bytes);
      }
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("食事を記録しました")}`);
    }
  }

  const mealEdit = rest.match(/^\/member\/(\d+)\/meal\/(\d+)\/edit$/);
  if (mealEdit) {
    const g = await trainingGuard(Number(mealEdit[1]));
    if (g.error) return g.error;
    const log = await getMealLog(env, g.member.id, Number(mealEdit[2]));
    if (!log) return html("Not found", 404);
    const photoMap = await mealPhotoStateMap(env, g.member.id);
    const photoState = photoMap.get(Number(log.id)) || null;
    if (method === "GET") return html(mealFormPage(team, g.member, log, photoState));
    if (method === "POST") {
      const fd = await request.formData();
      const parsed = parseMealForm(fd);
      const file = fd.get("photo");
      const hasFile = !!file && typeof file !== "string" && Number(file.size) > 0;
      const fileError = hasFile ? mealPhotoFileError(file) : "";
      if (parsed.error || fileError) {
        return html(mealFormPage(team, g.member, log, photoState, parsed.error || fileError,
          { log_date: String(fd.get("log_date") || ""), meal_type: String(fd.get("meal_type") || ""), memo: String(fd.get("memo") || "") }), 400);
      }
      await env.DB.prepare(
        "UPDATE meal_logs SET log_date = ?, meal_type = ?, memo = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(parsed.date, parsed.mealType, parsed.memo, nowIso(), log.id, g.member.id).run();
      if (hasFile) {
        /* 差し替え：古い写真は実体（R2／D1）ごと消してから新しい写真を保存する */
        await deleteMealPhotosForLog(env, g.member.id, log.id);
        const bytes = new Uint8Array(await file.arrayBuffer());
        await storeMealPhoto(env, team.id, g.member.id, log.id, String(file.type || "image/jpeg"), bytes);
      } else if (String(fd.get("remove_photo") || "") === "1") {
        await deleteMealPhotosForLog(env, g.member.id, log.id);
      }
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("食事記録を修正しました")}`);
    }
  }

  const mealDel = rest.match(/^\/member\/(\d+)\/meal\/(\d+)\/delete$/);
  if (mealDel && method === "POST") {
    const g = await trainingGuard(Number(mealDel[1]));
    if (g.error) return g.error;
    const log = await getMealLog(env, g.member.id, Number(mealDel[2]));
    if (!log) return html("Not found", 404);
    await deleteMealPhotosForLog(env, g.member.id, log.id);
    await env.DB.prepare("DELETE FROM meal_logs WHERE id = ? AND member_id = ?").bind(log.id, g.member.id).run();
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("食事記録を削除しました")}`);
  }

  /* 1日の合計摂取カロリーの保存（2026-12-03 本人確認・了承済みで追加）。
     その選手本人のセッションだけ（ガードは食事記録と共通＝trainingGuard）。
     選手×日付で1つの値を持ち、保存は上書き（INSERT ... ON CONFLICT で更新）。
     カロリー欄が空欄のときは、その日の値を消す */
  const mealCal = rest.match(/^\/member\/(\d+)\/meal-calorie$/);
  if (mealCal && method === "POST") {
    const g = await trainingGuard(Number(mealCal[1]));
    if (g.error) return g.error;
    const f = await readForm(request);
    const parsed = parseMealCalorieForm(f);
    const back = `/t/${team.slug}/member/${g.member.id}`;
    if (parsed.error) {
      return redirect(`${back}?msg=${encodeURIComponent(parsed.error)}`);
    }
    if (parsed.clear) {
      await env.DB.prepare("DELETE FROM meal_calories WHERE member_id = ? AND log_date = ?").bind(g.member.id, parsed.date).run();
      return redirect(`${back}?msg=${encodeURIComponent(`${fmtDayHead(parsed.date)}の合計摂取カロリーを消しました`)}`);
    }
    await env.DB.prepare(
      `INSERT INTO meal_calories (team_id, member_id, log_date, calories, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id, log_date) DO UPDATE SET calories = excluded.calories, updated_at = excluded.updated_at`
    ).bind(team.id, g.member.id, parsed.date, parsed.calories, nowIso(), nowIso()).run();
    return redirect(`${back}?msg=${encodeURIComponent(`${fmtDayHead(parsed.date)}の合計摂取カロリー（${parsed.calories.toLocaleString("ja-JP")} kcal）を保存しました`)}`);
  }

  /* メモを見返す（全部見る）：その選手のメモすべてを折りたたみなしで時系列（古い順）に並べる専用ページ。
     開けるのは、本人のセッション（または管理者）と、指導者ビュー（閲覧専用）だけ */
  const memoAll = rest.match(/^\/member\/(\d+)\/memos$/);
  if (memoAll && method === "GET") {
    const member = await getMember(env, team.id, Number(memoAll[1]));
    if (!member) return html("Not found", 404);
    if (Number(member.active ?? 1) === 0 && !adminFlag) return html(memberDisabledPage(team), 404);
    const recs = await memberRecords(env, member.id);
    const mms = await memberMemos(env, member.id);
    if (await memberAccess(env, request, team, member)) {
      return html(memosAllPage(team, member, recs, mms, false));
    }
    if (await hasCoachAccess(env, request, team)) {
      return html(memosAllPage(team, member, recs, mms, true));
    }
    if (ownMemberId && ownMemberId !== Number(member.id)) {
      return html(memberForbiddenPage(team, ownMemberId), 403);
    }
    return redirect(`/t/${team.slug}/member/${member.id}`);
  }

  /* のびしろメモ（独立メモ。測定回とは独立。その選手本人のセッションでのみ追加・編集・削除できる。
     指導者ビュー・管理者・他の選手・チーム入室だけでは操作できない） */
  const memoGuard = async (memberId) => {
    const member = await getMember(env, team.id, memberId);
    if (!member) return { error: html("Not found", 404) };
    if (Number(member.active ?? 1) === 0) return { error: html(memberDisabledPage(team), 404) };
    if (ownMemberId !== Number(member.id)) {
      if (ownMemberId) return { error: html(memberForbiddenPage(team, ownMemberId), 403) };
      return { error: redirect(`/t/${team.slug}/member/${member.id}`) };
    }
    return { member };
  };

  const memoNew = rest.match(/^\/member\/(\d+)\/memo\/new$/);
  if (memoNew) {
    const g = await memoGuard(Number(memoNew[1]));
    if (g.error) return g.error;
    if (method === "GET") return html(memoFormPage(team, g.member, null));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = parseMemoForm(f);
      if (parsed.error) {
        return html(memoFormPage(team, g.member, null, parsed.error,
          { memo_date: String(f.memo_date || ""), body: String(f.body || "") }), 400);
      }
      await env.DB.prepare(
        "INSERT INTO memos (team_id, member_id, memo_date, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(team.id, g.member.id, parsed.date, parsed.body, nowIso(), nowIso()).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("のびしろメモを追加しました")}`);
    }
  }

  const memoEdit = rest.match(/^\/member\/(\d+)\/memo\/(\d+)\/edit$/);
  if (memoEdit) {
    const g = await memoGuard(Number(memoEdit[1]));
    if (g.error) return g.error;
    const memo = await getMemo(env, g.member.id, Number(memoEdit[2]));
    if (!memo) return html("Not found", 404);
    if (method === "GET") return html(memoFormPage(team, g.member, memo));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = parseMemoForm(f);
      if (parsed.error) {
        return html(memoFormPage(team, g.member, memo, parsed.error,
          { memo_date: String(f.memo_date || ""), body: String(f.body || "") }), 400);
      }
      await env.DB.prepare(
        "UPDATE memos SET memo_date = ?, body = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(parsed.date, parsed.body, nowIso(), memo.id, g.member.id).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("のびしろメモを修正しました")}`);
    }
  }

  const memoDel = rest.match(/^\/member\/(\d+)\/memo\/(\d+)\/delete$/);
  if (memoDel && method === "POST") {
    const g = await memoGuard(Number(memoDel[1]));
    if (g.error) return g.error;
    const memo = await getMemo(env, g.member.id, Number(memoDel[2]));
    if (!memo) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM memos WHERE id = ? AND member_id = ?").bind(memo.id, g.member.id).run();
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("のびしろメモを削除しました")}`);
  }

  /* 指導者からの一言コメント。書き込み・編集・削除は、そのチームの「指導者セッション」だけが
     行える（選手本人・他選手・管理者・チーム入室だけでは不可。hasCoachAccess は管理者も含むため、
     書き込みの判定には使わず、指導者セッションそのものを直接確認する）。
     選手が他人のコメントを操作しようとした場合は403にする */
  const coachCommentGuard = async (memberId) => {
    const member = await getMember(env, team.id, memberId);
    if (!member) return { error: html("Not found", 404) };
    if (Number(member.active ?? 1) === 0) return { error: html(memberDisabledPage(team), 404) };
    const s = await getSession(env, request, COACH_COOKIE, "coach");
    if (s && Number(s.team_id) === Number(team.id)) return { member };
    if (ownMemberId) return { error: html(memberForbiddenPage(team, ownMemberId), 403) };
    return { error: redirect(`/t/${team.slug}/member/${member.id}`) };
  };

  const ccNew = rest.match(/^\/member\/(\d+)\/coach-comment\/new$/);
  if (ccNew) {
    const g = await coachCommentGuard(Number(ccNew[1]));
    if (g.error) return g.error;
    if (method !== "POST") return redirect(`/t/${team.slug}/member/${g.member.id}`);
    const f = await readForm(request);
    const parsed = parseCoachCommentForm(f);
    if (parsed.error) {
      return html(await personalPage(env, team, g.member, "", false, true, parsed.error), 400);
    }
    await env.DB.prepare(
      "INSERT INTO coach_comments (team_id, member_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(team.id, g.member.id, parsed.body, nowIso(), nowIso()).run();
    /* プッシュ通知（付随処理。失敗してもコメント投稿は成功扱い。2026-12-04 追加） */
    scheduleCoachCommentPush(ctx, env, team, [g.member.id]);
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("コメントを書きました")}`);
  }

  const ccEdit = rest.match(/^\/member\/(\d+)\/coach-comment\/(\d+)\/edit$/);
  if (ccEdit) {
    const g = await coachCommentGuard(Number(ccEdit[1]));
    if (g.error) return g.error;
    const comment = await getCoachComment(env, g.member.id, Number(ccEdit[2]));
    if (!comment) return html("Not found", 404);
    if (method === "GET") return html(coachCommentFormPage(team, g.member, comment));
    if (method === "POST") {
      const f = await readForm(request);
      const parsed = parseCoachCommentForm(f);
      if (parsed.error) {
        return html(coachCommentFormPage(team, g.member, comment, parsed.error,
          { body: String(f.body || "") }), 400);
      }
      await env.DB.prepare(
        "UPDATE coach_comments SET body = ?, updated_at = ? WHERE id = ? AND member_id = ?"
      ).bind(parsed.body, nowIso(), comment.id, g.member.id).run();
      return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("コメントを修正しました")}`);
    }
  }

  const ccDel = rest.match(/^\/member\/(\d+)\/coach-comment\/(\d+)\/delete$/);
  if (ccDel && method === "POST") {
    const g = await coachCommentGuard(Number(ccDel[1]));
    if (g.error) return g.error;
    const comment = await getCoachComment(env, g.member.id, Number(ccDel[2]));
    if (!comment) return html("Not found", 404);
    await env.DB.prepare("DELETE FROM coach_comments WHERE id = ? AND member_id = ?").bind(comment.id, g.member.id).run();
    return redirect(`/t/${team.slug}/member/${g.member.id}?msg=${encodeURIComponent("コメントを削除しました")}`);
  }

  if (!hasTeam && method === "GET") return html(teamCodePage(team));
  return html("Not found", 404);
}

/* ================= トップ・ルーティング ================= */

/* トップページ最上部のヒーローイラスト（案4：シンプルなノートの表紙。原稿は hero_candidates/hero_4_cover.svg） */
const HERO_NOTE_SVG = `<svg viewBox="0 0 340 224" role="img" aria-label="のびしろノートの表紙イラスト" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="170" cy="206" rx="104" ry="8" fill="#2B2622" opacity="0.07"/>
  <g transform="rotate(-3 170 112)">
    <rect x="100" y="22" width="140" height="180" rx="10" fill="#13007D" stroke="#2B2622" stroke-width="2.5"/>
    <line x1="120" y1="22" x2="120" y2="202" stroke="#E2631F" stroke-width="3"/>
    <g fill="#FDF9F4" stroke="#2B2622" stroke-width="2">
      <circle cx="110" cy="46" r="5.5"/>
      <circle cx="110" cy="78" r="5.5"/>
      <circle cx="110" cy="110" r="5.5"/>
      <circle cx="110" cy="142" r="5.5"/>
      <circle cx="110" cy="174" r="5.5"/>
    </g>
    <rect x="132" y="58" width="94" height="66" rx="8" fill="#FFFDF8" stroke="#2B2622" stroke-width="2.5"/>
    <text x="179" y="88" text-anchor="middle" font-family="'Noto Sans CJK JP','Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif" font-size="19" font-weight="700" fill="#2B2622">のびしろ</text>
    <text x="179" y="113" text-anchor="middle" font-family="'Noto Sans CJK JP','Hiragino Kaku Gothic ProN','Noto Sans JP',sans-serif" font-size="19" font-weight="700" fill="#2B2622">ノート</text>
    <text x="179" y="142" text-anchor="middle" font-family="sans-serif" font-size="9" letter-spacing="2.5" fill="#D5D5EE">mealpower</text>
    <polyline points="140,172 158,160 174,166 196,148" fill="none" stroke="#FFFDF8" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
    <g fill="#FFFDF8">
      <circle cx="140" cy="172" r="3.4"/>
      <circle cx="158" cy="160" r="3.4"/>
      <circle cx="174" cy="166" r="3.4"/>
      <circle cx="196" cy="148" r="3.4"/>
    </g>
  </g>
  <g fill="#E2631F" opacity="0.85">
    <path d="M52 36 L54.2 42.8 L61 45 L54.2 47.2 L52 54 L49.8 47.2 L43 45 L49.8 42.8 Z"/>
    <path d="M290 30 L291.8 35.2 L297 37 L291.8 38.8 L290 44 L288.2 38.8 L283 37 L288.2 35.2 Z"/>
  </g>
</svg>`;

function topPage(loginError = "", registerError = "", coachError = "") {
  /* ログインまわりは「個人ログイン／指導者ログイン／新規登録」の3つの折りたたみ
     セクションに分ける（2026-11-23 本人指示「ログイン画面もごちゃごちゃしてるから、
     それぞれセクションでとじよ」＋全体方針「極力、無駄なスクロールを減らす」）。
     初期状態はすべて閉じる。ログイン・登録でエラーになったときは、そのセクションだけ
     開いた状態で再表示し、エラーとフォームがすぐ見えるようにする。
     認証方式・入力項目・バリデーションは従来どおり（並びと開閉だけの変更）。
     JS無効時は accScript が付ける html.js が無いため、全セクションが開いて見える */
  const body = `
  <h2>のびしろノートとは</h2>
  <div class="card">
    <p style="font-size:14px;">測った記録や、日々の学びを書き残していくノートです。自分の変化が見えるから、次に頑張ることが分かります。</p>
    ${infoDetails("このノートについて", `<p style="font-size:13.5px;margin-top:8px;">学んだことを記録すると、あとから振り返って反復でき、知識として蓄えられます。続けることが、成長の力になります。</p>`)}
  </div>
  ${accSection("sec-login", "個人ログイン", { open: !!loginError }, `
    ${loginError ? `<div class="error">${esc(loginError)}</div>` : ""}
    <p style="font-size:13.5px;">チームコードとパスワードを入力してください。<br>チームコード＝<b>チームから案内されたコード</b><br>パスワード＝<b>登録したパスワード</b></p>
    <form method="POST" action="/login">
      <label>チームコード</label>
      <input name="code" type="text" required autocomplete="username" placeholder="チームから案内されたコード">
      <label>パスワード</label>
      <input name="password" type="password" inputmode="numeric" required autocomplete="current-password" placeholder="登録したパスワードを入力してください">
      <button class="btn" type="submit">ログイン</button>
    </form>
    ${infoDetails("ログインについて", `<p style="font-size:13.5px;margin-top:8px;">同じパスワードの選手が複数いる場合は、ログインの途中で自分の名前を選ぶ画面が出ます。</p>
        <p style="font-size:13.5px;margin-top:4px;">個人ページは、登録した本人だけが見られます。他の選手の情報は表示されません（個人情報保護のため）。</p>`)}`)}
  ${accSection("sec-coach-login", "指導者ログイン", { open: !!coachError }, `
    ${coachError ? `<div class="error">${esc(coachError)}</div>` : ""}
    <p style="font-size:13.5px;">指導者の方は、「チームコード」と「指導者コード」の両方を入力して入ってください。</p>
    ${infoDetails("指導者ログインについて", `<p style="font-size:13.5px;margin-top:8px;">指導者画面と、全選手の個人ページ（閲覧専用）が見られます。見られるのは、ご自身のチームの情報だけです。選手が知っているチームコードだけでは開けません。</p>`)}
    <form method="POST" action="/coach-login">
      <label>チームコード</label>
      <input name="code" type="text" required autocomplete="username" placeholder="チームから案内されたコード">
      <label>指導者コード</label>
      <input name="coach_code" type="text" inputmode="numeric" required autocomplete="current-password" placeholder="運営から案内された5桁のコード">
      <button class="btn orange" type="submit">指導者として入る</button>
    </form>`)}
  ${accSection("sec-register", "新規登録", { open: !!registerError }, `
    ${registerError ? `<div class="error">${esc(registerError)}</div>` : ""}
    <p style="font-size:13.5px;">まだ登録していない方は、チームコード（ID）を入力して登録画面へ進んでください。</p>
    ${infoDetails("登録について", `<p style="font-size:13.5px;margin-top:8px;">登録は名前と電話番号だけです。パスワードは、電話番号のままか、自分の好きな数字（4桁以上の数字）かを選べます。</p>`)}
    <form method="POST" action="/register-start">
      <label>チームコード（ID）</label>
      <input name="code" type="text" required autocomplete="off" placeholder="チームから案内されたコード">
      <button class="btn orange" type="submit">新規登録へ進む</button>
    </form>
    <p class="note">このノートはチームコードをお持ちの方専用で、お持ちでない方は登録・利用できません。</p>`)}
  <div class="card">
    <p style="font-size:14px;">チームの専用URL（QRコード）の案内がある場合は、そちらからも入れます。</p>
  </div>
  ${accScript()}`;
  /* トップのヒーロー（2026-11-27 デザイン刷新・モックv6）：ブランドとリードを出す。
     神戸国際専用版では当初コラージュ写真（野球1枚）も出していたが、2026-12-03 の
     追加指示（野球写真がうまく反映されないため一旦消してロゴだけでよい）で写真を
     すべて外し、ロゴ（.teamlogo）だけが主役の表示にした */
  const heroHtml = `
<div class="hero">
  <div class="teamlogo"><img src="/img/kobe-kokusai-logo.jpg" alt="神戸国際大付属高校硬式野球部（KOBE Kokusai FUZOKU）"></div>
  <div class="tag"><span>成長管理プログラム</span></div>
  <div class="brand">のびしろノート</div>
  <div class="en">Nobishiro Note — Growth Record for Athletes</div>
  <p class="lead">自分の記録を溜めて、<br><span class="u">成長につなげる</span>ノート。</p>
  <div class="kw">
    <div class="k"><div class="en">Monitoring</div><div class="jp">モニタリング</div></div>
    <div class="k"><div class="en">Learn &amp; Record</div><div class="jp">学んで記録</div></div>
    <div class="k"><div class="en">Grow</div><div class="jp">伸びる</div></div>
  </div>
</div>`;
  return layout({ title: "自分の記録を溜めて、成長につなげるノート", fullTitle: SEO_TITLE, headExtra: seoHeadExtra(), headerSub: "自分の記録を溜めて、成長につなげるノート", body, headerHtml: heroHtml });
}

/* ID（チームコード）からチームを特定する。コードはハッシュ保存のため全チームと照合する */
async function findTeamByCode(env, code) {
  const c = String(code || "");
  if (!c) return null;
  const codeHash = await sha256Hex(c);
  const res = await env.DB.prepare("SELECT * FROM teams ORDER BY id ASC").all();
  for (const t of res.results || []) {
    if (t.code_hash === codeHash) return t;
  }
  return null;
}

/* 複数の Set-Cookie を付けたリダイレクト（チーム入室＋選手本人のセッションを同時発行する用） */
function redirectWithCookies(location, cookies) {
  const h = new Headers({ Location: location });
  for (const c of cookies) h.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers: h });
}

/* トップページからのログイン: ID＝チームコード／パスワード＝登録したパスワード
   （登録時に選んだ「電話番号」または「自分の好きな数字」。どちらが違うか判別できないよう、
   コード違い・パスワード違いは共通のエラー文言にする） */
async function handleTopLogin(env, request) {
  const f = await readForm(request);
  const team = await findTeamByCode(env, String(f.code || ""));
  if (!team) return html(topPage("チームコードまたはパスワードが違います。入力内容をご確認ください。"), 401);
  const { candidates } = await resolveLoginByPassword(env, team.id, f.password || "");
  if (!candidates.length) {
    return html(topPage("チームコードまたはパスワードが違います。入力内容をご確認ください。パスワードを忘れた場合は、指導者か運営に確認してもらってください。"), 401);
  }
  const teamToken = await createSession(env, "team", team.id);
  if (candidates.length === 1) {
    const memberToken = await createSession(env, "member", team.id, candidates[0].id);
    return redirectWithCookies(`/t/${team.slug}/member/${candidates[0].id}`,
      [setCookie(TEAM_COOKIE, teamToken), setCookie(MEMBER_COOKIE, memberToken)]);
  }
  /* 同じパスワードの選手が複数: 名前を選んで本人を特定する（既存の選択フローにつなぐ。候補は認証を通過した選手だけ） */
  const pToken = randomHex(24);
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await env.DB.prepare("INSERT INTO pending_logins (token, team_id, member_ids, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(pToken, team.id, JSON.stringify(candidates.map((x) => x.id)), nowIso(), expires).run();
  return html(phoneSelectPage(team, candidates, pToken), 200, { "Set-Cookie": setCookie(TEAM_COOKIE, teamToken) });
}

/* トップページからの指導者ログイン: チームコード＋指導者コードの2コード方式（チームページ側の
   /t/<slug>/coach-login と同じ照合・同じセッション発行）。トップではチームをコードで特定するため、
   チーム不明・指導者コード未設定・コード違いは、判別できないよう共通エラーにする */
async function handleTopCoachLogin(env, request) {
  const f = await readForm(request);
  const err = "コードが違います。チームコードと指導者コードを確認してください。";
  const team = await findTeamByCode(env, String(f.code || ""));
  if (!team || !team.coach_code_hash) return html(topPage("", "", err), 401);
  const coachHash = await sha256Hex(String(f.coach_code || ""));
  if (coachHash !== team.coach_code_hash) return html(topPage("", "", err), 401);
  const token = await createSession(env, "coach", team.id);
  return redirect(`/t/${team.slug}/coach`, { "Set-Cookie": setCookie(COACH_COOKIE, token) });
}

/* トップページからの新規登録導線: ID（チームコード）を入れてから登録画面へ進む */
async function handleRegisterStart(env, request) {
  const f = await readForm(request);
  const team = await findTeamByCode(env, String(f.code || ""));
  if (!team) return html(topPage("", "ID（チームコード）が違います。チームコードをお持ちでない方は登録できません。"), 401);
  const teamToken = await createSession(env, "team", team.id);
  return redirect(`/t/${team.slug}/register`, { "Set-Cookie": setCookie(TEAM_COOKIE, teamToken) });
}

function dbPendingPage() {
  const body = `
  <h2>ただいま準備中です</h2>
  <div class="card"><p style="font-size:14px;">システムのデータベース接続を準備しています。公開までしばらくお待ちください。</p></div>`;
  return layout({ title: "準備中", headerSub: "自分の記録を溜めて、成長につなげるノート", body });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      /* ホーム画面追加（manifest・アイコン）は DB 接続前でも配信する */
      if (request.method === "GET") {
        if (path === "/sw.js") return pushSwResponse();
        if (path === "/manifest.webmanifest") return manifestResponse();
        if (path === "/robots.txt") return robotsTxtResponse();
        if (path === "/sitemap.xml") return sitemapXmlResponse();
        if (path === "/icons/icon-192.png") return iconPngResponse(ICON_192_B64);
        if (path === "/icons/icon-512.png") return iconPngResponse(ICON_512_B64);
        if (path === "/apple-touch-icon.png" || path === "/apple-touch-icon-precomposed.png") return iconPngResponse(ICON_180_B64);
        if (path === "/img/recovery-pro.jpg") return recoveryProJpgResponse();
        /* 神戸国際専用：チームロゴは静的アセット（img/kobe-kokusai-logo.jpg）から配信する */
        if (path === "/img/kobe-kokusai-logo.jpg" && env.ASSETS) {
          const res = await env.ASSETS.fetch(request);
          if (res && res.status === 200) return res;
        }
        /* 競技写真は静的アセット（system/img/ 配下）から配信する（2026-11-27 デザイン刷新） */
        if (path.startsWith("/img/sport-") && path.endsWith(".jpg") && env.ASSETS) {
          const key = path.slice("/img/sport-".length, -".jpg".length);
          if (SPORT_PHOTO_KEYS.includes(key)) {
            const res = await env.ASSETS.fetch(request);
            if (res && res.status === 200) return res;
          }
        }
      }
      if (!env.DB) {
        if (path === "/") return html(dbPendingPage(), 503);
        return html(dbPendingPage(), 503);
      }
      await ensureSchema(env);
      if (path === "/" && request.method === "GET") return html(topPage());
      if (path === "/login" && request.method === "POST") return await handleTopLogin(env, request);
      if (path === "/coach-login" && request.method === "POST") return await handleTopCoachLogin(env, request);
      if (path === "/register-start" && request.method === "POST") return await handleRegisterStart(env, request);
      if (path === "/admin" || path.startsWith("/admin/")) return withNoindex(await handleAdmin(env, request, url, path));
      if (path.startsWith("/t/")) return withNoindex(await handleTeam(env, request, url, path, ctx));
      return html("Not found", 404);
    } catch (e) {
      return html(layout({
        title: "エラー",
        headerSub: "",
        body: `<h2>エラーが発生しました</h2><div class="card"><p style="font-size:14px;">時間をおいて再度お試しください。</p></div>`,
      }), 500);
    }
  },
};
