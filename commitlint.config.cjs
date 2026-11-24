module.exports = {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "body-max-line-length": [0],
    "no-co-authored-by": [2, "always"],
  },
  plugins: [
    {
      rules: {
        "no-co-authored-by": ({ raw }) => [
          !/co-authored-by:/i.test(raw ?? ""),
          "No usar Co-Authored-By",
        ],
      },
    },
  ],
};
