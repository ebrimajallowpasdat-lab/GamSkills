#include <iostream>

int main(){
    std::string name;
    std::string country ;
    int days;
    int places;
    int fees = 20;
    double total;
    char currency =  'D';
    double you_pay;
    std::string code = "none";
 std::cout << "whats your name ";
 std::cin >> name;
 
 if (name == "ebrima")
 {
    std::cout << "where are you going? ";
    std::cin >> country;
    std::cout << "How many days for your stay? ";
    std::cin >> days;
    std::cout << "How many places do you want to visit? ";
    std::cin >> places; 
   total = days * places *2;
   you_pay = total + fees;
   std::cout << "******************************************** 1111111 " << std::endl;
   std::cout << "******************************************** 2222222 " << std::endl;
   std::cout << "******************************************** 3333333 " << std:: endl ;
   std::cout << "Name is " << name << std::endl;
   std::cout << "Going to " << country << std::endl;
   std::cout << "expecting to stay  " << days << " days" << std::endl;
   std::cout << "Number of places expected to visit " << places << " places" << std::endl;
   std::cout << "Your total is " << currency << total << ".00"<< std::endl;
   std::cout << "Fees to pay is " << currency << fees << ".00" << std::endl;
   std::cout << "You should pay " << currency << you_pay << ".00" << std::endl;
   std::cout << "Thank  you for your services " << name << "." << std::endl;
   std::cout << "******************************************** 1111111 " << std::endl;
   std::cout << "******************************************** 2222222 " << std::endl;
   std::cout << "******************************************** 3333333 " << std::endl;
 }

 else{
    std::cout << "Account lock what is the Emergency code";
    std::cin >> code;
 }
 
    return 0 ;
}