#pragma once
#include <cmath>
#include <cstdio>
#include <functional>
#include <string>
#include <vector>

namespace test {
inline std::vector<std::pair<std::string, std::function<void()>>>& registry() {
  static std::vector<std::pair<std::string, std::function<void()>>> r;
  return r;
}
inline int& failures() { static int f = 0; return f; }
struct Registrar {
  Registrar(const char* name, std::function<void()> fn) {
    registry().emplace_back(name, std::move(fn));
  }
};
inline void check(bool cond, const char* expr, const char* file, int line) {
  if (!cond) {
    ++failures();
    std::printf("  FAIL %s:%d: %s\n", file, line, expr);
  }
}
} // namespace test

#define TEST(name)                                                     \
  static void name();                                                  \
  static ::test::Registrar registrar_##name(#name, name);              \
  static void name()
#define CHECK(cond) ::test::check((cond), #cond, __FILE__, __LINE__)
#define CHECK_NEAR(a, b, eps) CHECK(std::fabs((a) - (b)) <= (eps))
