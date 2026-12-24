#include <cstdio>
#include "TestHarness.hpp"

int main() {
  int failedTests = 0;
  for (auto& [name, fn] : test::registry()) {
    const int before = test::failures();
    fn();
    const bool ok = test::failures() == before;
    if (!ok) ++failedTests;
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name.c_str());
  }
  std::printf("%zu tests, %d failed, %d failed checks\n",
              test::registry().size(), failedTests, test::failures());
  return failedTests == 0 ? 0 : 1;
}
